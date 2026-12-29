'use strict';

/** Runtime state, session and model files stay gitignored and untracked. */

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const stateDefaults = [...fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
  .matchAll(/^#?\s*[A-Z][A-Z0-9_]*_PATH=\.\/(\S+)/gm)]
  .map((m) => m[1])
  .filter((rel) => !rel.startsWith('data/'));

const MUST_IGNORE = [
  '.env',
  'wa-bridge.db',
  'wa-bridge.db-shm',
  'wa-bridge.db-wal',
  'models/any.pt',
  'models/any.bin',
  'models/any.safetensors',
  'models/any.onnx',
  ...stateDefaults,
];

it('.env.example lists path-backed runtime state defaults', () => {
  assert.ok(stateDefaults.includes('bot-state.db'), stateDefaults.join(', '));
  assert.ok(stateDefaults.includes('wa-bridge.db'), stateDefaults.join(', '));
});

it('all runtime state, session and model paths are gitignored', () => {
  const res = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
    cwd: ROOT,
    input: `${MUST_IGNORE.join('\n')}\n`,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const ignored = new Set(res.stdout.split(/\r?\n/).filter(Boolean));
  const missing = MUST_IGNORE.filter((rel) => !ignored.has(rel));
  assert.deepEqual(missing, [], `must be in .gitignore: ${missing.join(', ')}`);
});

it('no runtime state, session database or model weights are tracked', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const exact = new Set(MUST_IGNORE.filter((rel) => !rel.startsWith('models/')));
  const bad = tracked.filter((rel) => exact.has(rel) || /\.(?:pt|bin|safetensors|onnx)$/.test(rel));
  assert.deepEqual(bad, []);
});
