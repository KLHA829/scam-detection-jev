'use strict';

/** Runtime state, session and model files stay gitignored and untracked. */

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const git = (args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });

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
  assert.ok(stateDefaults.includes('blocks.jsonl'), stateDefaults.join(', '));
  assert.ok(stateDefaults.includes('wa-bridge.db'), stateDefaults.join(', '));
});

for (const rel of MUST_IGNORE) {
  it(`${rel} is gitignored`, () => {
    assert.equal(git(['check-ignore', '-q', '--no-index', rel]).status, 0, `${rel} must be in .gitignore`);
  });
}

it('no runtime state, session database or model weights are tracked', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const exact = new Set(MUST_IGNORE.filter((rel) => !rel.startsWith('models/')));
  const bad = tracked.filter((rel) => exact.has(rel) || /\.(?:pt|bin|safetensors|onnx)$/.test(rel));
  assert.deepEqual(bad, []);
});
