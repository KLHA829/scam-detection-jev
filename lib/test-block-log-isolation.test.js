'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');

const SETUP_SCRIPT = path.join(__dirname, '../scripts/block-log-test-setup.js');
const BLOCK_LOG_MODULE = path.join(__dirname, 'store/block-log.js');

function runNodeAsync(args, { cwd, env, timeout = 30_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, timedOut, stdout, stderr });
    });
  });
}

describe('block-log test isolation', { concurrency: true }, () => {
  for (const [state, original] of [
    ['populated', '{"operator":"existing record"}\n'],
    ['empty', ''],
    ['missing', null],
  ]) {
    it(`block-log test setup leaves an inherited operator block log untouched (${state})`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-regression-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const operatorLog = path.join(dir, 'operator-blocks.jsonl');
      if (original !== null) fs.writeFileSync(operatorLog, original);
      const defaultLog = path.join(dir, 'blocks.jsonl');
      const env = { ...process.env, BOT_STATE_DB_PATH: operatorLog };
      delete env.NODE_TEST_CONTEXT;
      const script = [
        `const { appendBlockRecord } = require(${JSON.stringify(BLOCK_LOG_MODULE)});`,
        `appendBlockRecord({ chatId: 'test@c.us', blocked: true });`,
        `if (process.env.BOT_STATE_DB_PATH === ${JSON.stringify(operatorLog)}) process.exit(2);`,
      ].join('\n');
      const result = await runNodeAsync(['--require', SETUP_SCRIPT, '-e', script], { cwd: dir, env });
      assert.equal(result.timedOut, false, `timed out:\n${result.stdout}${result.stderr}`);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(fs.existsSync(operatorLog) ? fs.readFileSync(operatorLog, 'utf8') : null, original);
      assert.equal(fs.existsSync(defaultLog), false);
      assert.deepEqual(fs.readdirSync(dir), original === null ? [] : ['operator-blocks.jsonl']);
    });
  }

  it('block-log test setup never writes state into the working directory', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-cwd-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env };
    delete env.BOT_STATE_DB_PATH;
    delete env.NODE_TEST_CONTEXT;
    const script = [
      `const { appendBlockRecord } = require(${JSON.stringify(BLOCK_LOG_MODULE)});`,
      `appendBlockRecord({ chatId: 'cwd-check@c.us', blocked: true });`,
    ].join('\n');
    const result = await runNodeAsync(['--require', SETUP_SCRIPT, '-e', script], { cwd: dir, env });
    assert.equal(result.timedOut, false, `timed out:\n${result.stdout}${result.stderr}`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(fs.readdirSync(dir), [], 'a shared blocks.jsonl lets concurrent runs supersede each other');
  });
});
