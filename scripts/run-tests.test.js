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
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      'scripts/run-tests.js',
      `--env-file=${envFile}`,
      'test/support/env-file-sentinel.test.js',
    ], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr + result.stdout);

    // Stripping the env-file flag and its separate value leaves the unmatched
    // selector for the vacuous-run guard, which must still fail the run.
    const miss = spawnSync(process.execPath, [
      'scripts/run-tests.js',
      '--env-file', envFile,
      'test/support/does-not-exist-*.test.js',
    ], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env });
    assert.equal(miss.status, 1, miss.stderr + miss.stdout);
    // Node 20's `node --test` rejects the unmatched glob before the guard runs,
    // so the launcher diagnostic is only pinned on glob-capable Node.
    if (typeof fs.globSync === 'function') {
      assert.match(miss.stderr, /matched no files/);
    }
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
  assert.equal(targetExists('lib/*.test.js'), true);
  assert.equal(targetExists('lib/env-settings.test.*'), true);
  assert.equal(targetExists('lib/'), true);
  assert.equal(targetExists('./lib/env-settings.test.js'), true);
  assert.equal(targetExists('./scripts/run-tests.test.*'), true);
  assert.equal(targetExists(path.resolve('scripts/run-tests.test.*')), true);
  assert.equal(targetExists(path.resolve('scripts/run-tests.test.*').replace(/\\/g, '/')), true);
  assert.equal(targetExists(path.resolve('scripts/does-not-exist-*.test.js')), false);
  assert.equal(targetExists('lib/*.{test,spec}.js'), true);
  assert.equal(targetExists('scripts/{run-tests,missing}.test.*'), true);
  assert.equal(targetExists('scripts/{missing1,missing2}.test.js'), false);
  assert.equal(targetExists('scripts/run-tests.{test}.js'), false);
  assert.equal(targetExists('scripts/[!x]un-tests.test.js'), true);
  assert.equal(targetExists('scripts/[!r]un-tests.test.js'), false);
  assert.equal(targetExists('scripts/**/*.test.js'), true);
  assert.equal(targetExists('scripts/**/tests.test.js'), false);
  assert.equal(targetExists('scripts/**tests.test.js'), true);
  assert.equal(targetExists('scripts/@(run-tests).test.js'), true);
  assert.equal(targetExists('scripts/{a..c}uild-wa-bridge.test.js'), true);
  assert.equal(targetExists('scripts/[z-a].test.js'), false);
  assert.equal(targetExists('scripts/[!]uild-wa-bridge.test.*'), false);
  assert.equal(targetExists('lib/.'), true);
  assert.equal(targetExists('lib/does-not-exist-*.test.js'), false);
  assert.equal(targetExists('no-such-file.test.js'), false);
  assert.equal(targetExists(path.resolve('lib/env-settings.test.js')), true);
});

it('does not recurse into subtrees for shallow unmatched globs', () => {
  const { targetExists } = require('./run-tests');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-glob-'));
  try {
    const nested = path.join(tmpDir, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'deep.test.js'), '');
    assert.equal(targetExists(path.join(tmpDir, '*.test.js')), false);
    assert.equal(targetExists(path.join(tmpDir, '**', '*.test.js')), true);
    // A trailing '/.' only matches directories, never plain files.
    fs.writeFileSync(path.join(tmpDir, 'top.test.js'), '');
    assert.equal(targetExists(`${tmpDir}/*/.`), true);
    const flatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-flat-'));
    try {
      fs.writeFileSync(path.join(flatDir, 'only.test.js'), '');
      assert.equal(targetExists(`${flatDir}/*/.`), false);
    } finally {
      fs.rmSync(flatDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('preserves Node exit semantics across relative, absolute, brace, negated, globstar, and flag-targeted runs', async () => {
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

  // Plain-path targeted checks work across all supported Node versions (including Node 20).
  /** @type {Array<[string[], number]>} */
  const cases = [
    [['./scripts/build-wa-bridge.test.js'], 0],
    [[path.resolve('scripts/build-wa-bridge.test.js')], 0],
    [['--test-only', 'scripts/build-wa-bridge.test.js'], 0],
  ];

  // Glob selectors in `node --test` require Node >= 22 (fs.globSync).
  if (typeof fs.globSync === 'function') {
    cases.push(
      [['./scripts/build-wa-bridge.test.*'], 0],
      [[path.resolve('scripts/build-wa-bridge.test.*')], 0],
      [[path.resolve('scripts/does-not-exist-*.test.js')], 1],
      [['scripts/{build-wa-bridge,missing}.test.js'], 0],
      [['scripts/[!x]uild-wa-bridge.test.js'], 0],
      [['--test-only', 'scripts/[!x]uild-wa-bridge.test.js'], 0],
      [['scripts/**/tests.test.js'], 1],
      [['--test-only', 'scripts/build-wa-bridge.test.js', 'scripts/missing*.test.js'], 0],
      [['--test-only', 'scripts/missing*.test.js'], 1],
    );
  }

  // --test-rerun-failures requires Node >= 24.
  let tmpDir = null;
  if (typeof fs.globSync === 'function' && Number(process.versions.node.split('.')[0]) >= 24) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-rerun-'));
    const stateFile = path.join(tmpDir, 'rerun-state.json');
    cases.push([['--test-rerun-failures', stateFile, 'scripts/does-not-exist-*.test.js'], 1]);
  }

  try {
    const results = await Promise.all(cases.map(([args]) => runLauncher(args)));
    for (let i = 0; i < cases.length; i += 1) {
      const [args, expected] = cases[i];
      assert.equal(
        results[i].status,
        expected,
        `args=${JSON.stringify(args)}\n${results[i].stdout}${results[i].stderr}`,
      );
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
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
