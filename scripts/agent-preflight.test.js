'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  ensureNodeModules,
  findMainNodeModules,
  discoverTools,
} = require('./agent-preflight');

describe('scripts/agent-preflight.js', () => {
  it('discoverTools finds node and leanVerifyScript in this repository', () => {
    const tools = discoverTools();
    assert.equal(tools.node, process.execPath);
    assert.ok(tools.leanVerifyScript && tools.leanVerifyScript.endsWith(path.join('formal', 'lean', 'verify.sh')));
  });

  it('ensureNodeModules links main checkout node_modules in a fresh local clone', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const mainRepo = path.join(tmp, 'main');
    const cloneRepo = path.join(tmp, 'clone');
    fs.mkdirSync(path.join(mainRepo, 'node_modules', 'dummy-pkg'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n', 'utf8');

    const init = spawnSync('git', ['init', '--quiet'], { cwd: mainRepo });
    assert.equal(init.status, 0);
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
    spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: mainRepo });
    spawnSync('git', ['add', 'README.md'], { cwd: mainRepo });
    spawnSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: mainRepo });

    const clone = spawnSync('git', ['clone', '--local', '--quiet', mainRepo, cloneRepo]);
    assert.equal(clone.status, 0);

    const found = findMainNodeModules(cloneRepo);
    assert.equal(found, path.resolve(mainRepo, 'node_modules'));

    const dry = ensureNodeModules(cloneRepo, true);
    assert.equal(dry.status, 'would_link');
    assert.equal(fs.existsSync(path.join(cloneRepo, 'node_modules')), false);

    const linked = ensureNodeModules(cloneRepo, false);
    assert.equal(linked.status, 'linked');
    assert.equal(fs.existsSync(path.join(cloneRepo, 'node_modules', 'dummy-pkg')), true);

    const second = ensureNodeModules(cloneRepo, false);
    assert.equal(second.status, 'present');
  });

  it('CLI --json and --py-test test_url_parity_invariants exit 0', () => {
    const root = path.resolve(__dirname, '..');
    const jsonRes = spawnSync(process.execPath, ['scripts/agent-preflight.js', '--json'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.nodeModules.status, 'present');
    assert.ok(parsed.tools.node);
    // torchPython must only point to a virtualenv dir (never shadowed by system PATH python)
    if (parsed.tools.torchPython) {
      assert.match(parsed.tools.torchPython, /venv/i);
    }

    const pyRes = spawnSync(
      process.execPath,
      ['scripts/agent-preflight.js', '--py-test', 'test_url_parity_invariants'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(pyRes.status, 0, `${pyRes.stdout}\n${pyRes.stderr}`);
    assert.match(`${pyRes.stdout}\n${pyRes.stderr}`, /OK/);
  });
});
