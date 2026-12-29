'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { defaultGates, runGate, runAllGates, formatSummary } = require('./run-check');

function makeFakeChild(behavior) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  setImmediate(() => behavior(child));
  return child;
}

describe('scripts/run-check.js', () => {
  it('builds POSIX and Windows default gate commands cleanly', () => {
    const posix = defaultGates('linux', '/usr/bin/node');
    assert.deepEqual(
      posix.map((g) => g.name),
      ['ci-static-gates', 'lint', 'typecheck', 'test']
    );
    assert.equal(posix[1].command, 'npm');
    assert.equal(posix[1].shell, false);
    assert.equal(posix[0].command, '/usr/bin/node');

    const win = defaultGates('win32', 'C:\\node.exe');
    assert.equal(win[1].command, 'npm.cmd');
    assert.equal(win[1].shell, true);
    assert.equal(win[2].command, 'npm.cmd');
    assert.equal(win[2].shell, true);
  });

  it('captures stdout, stderr, exit code, and spawn errors cleanly', async () => {
    const ok = await runGate(
      { name: 'ok-gate', command: 'node', args: ['-e', '1'] },
      () => makeFakeChild((child) => {
        child.stdout.write('hello out\n');
        child.stderr.write('hello err\n');
        child.emit('close', 0);
      })
    );
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, 'hello out\n');
    assert.equal(ok.stderr, 'hello err\n');
    assert.equal(ok.error, null);

    const signaled = await runGate(
      { name: 'sig-gate', command: 'node', args: [] },
      () => makeFakeChild((child) => child.emit('close', null))
    );
    assert.equal(signaled.status, 1);
    assert.equal(signaled.error, null);

    const errored = await runGate(
      { name: 'err-gate', command: 'missing-bin', args: [] },
      () => makeFakeChild((child) => child.emit('error', new Error('ENOENT')))
    );
    assert.equal(errored.status, 1);
    assert.match(errored.error.message, /ENOENT/);
  });

  it('runs gates concurrently and preserves deterministic input order', async () => {
    const started = [];
    const results = await runAllGates(
      [
        { name: 'slow', command: 'node', args: [] },
        { name: 'fast', command: 'node', args: [] },
      ],
      (cmd, args) => {
        const idx = started.length;
        started.push(`${cmd}:${args.join(',')}`);
        return makeFakeChild((child) => {
          const delay = idx === 0 ? 30 : 5;
          setTimeout(() => {
            child.stdout.write(`out-${idx}`);
            child.emit('close', idx === 0 ? 0 : 2);
          }, delay);
        });
      }
    );
    assert.equal(started.length, 2);
    assert.deepEqual(
      results.map((r) => ({ name: r.name, status: r.status, stdout: r.stdout })),
      [
        { name: 'slow', status: 0, stdout: 'out-0' },
        { name: 'fast', status: 2, stdout: 'out-1' },
      ]
    );
  });

  it('formats pass and fail summaries cleanly', () => {
    const passSummary = formatSummary(
      [
        { name: 'lint', status: 0, durationMs: 1200, stdout: '', stderr: '', error: null },
        { name: 'test', status: 0, durationMs: 3400, stdout: '', stderr: '', error: null },
      ],
      3500
    );
    assert.match(passSummary, /all 2 gates passed in 3\.5s/);
    assert.match(passSummary, /lint 1\.2s, test 3\.4s/);

    const failSummary = formatSummary(
      [
        { name: 'lint', status: 1, durationMs: 1000, stdout: '', stderr: '', error: null },
        { name: 'test', status: 0, durationMs: 2000, stdout: '', stderr: '', error: null },
      ],
      2100
    );
    assert.match(failSummary, /1 gate\(s\) failed \(lint\) in 2\.1s/);
  });

  it('drains >200 KB of failing buffered output on piped stdout without truncation', () => {
    const runCheckPath = path.join(__dirname, 'run-check.js');
    const script = [
      `const { emitResults } = require(${JSON.stringify(runCheckPath)});`,
      'const tail = "TAIL-FAILURE-DIAGNOSTIC-SENTINEL\\n";',
      'const big = "x".repeat(256 * 1024) + "\\n" + tail;',
      'emitResults([{ name: "test", status: 2, durationMs: 500, stdout: big, stderr: "err-sentinel\\n", error: null }], 500);',
    ].join('\n');
    const res = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(res.status, 2);
    assert.ok(res.stdout.length > 256 * 1024, `expected >256 KB stdout, got ${res.stdout.length}`);
    assert.match(res.stdout, /TAIL-FAILURE-DIAGNOSTIC-SENTINEL/);
    assert.match(res.stderr, /err-sentinel/);
    assert.match(res.stderr, /1 gate\(s\) failed \(test\)/);
  });
});
