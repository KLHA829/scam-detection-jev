'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  readJsonFile,
  writeJsonFileAtomic,
  createRecoverableJsonStore,
} = require('./json-store');
const { createUserRestoredChats } = require('./user-restored-chats');
const { createReviewQueue } = require('./review-queue');
const { createOperatorState } = require('./operator-mode');
const { createLlmReviewCooldownStore } = require('./llm-review-cooldown');
const { createBotContactNames } = require('./bot-contact-names');
const { appendBlockRecord } = require('./block-log');

async function captureConsole(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
  return lines;
}

function makeTempDir(t, prefix = 'json-store-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function modeOf(filePath) {
  return fs.statSync(filePath).mode & 0o777;
}

describe('json-store corrupt JSON logging', () => {
  it('keeps malformed JSON contents out of logs when Node includes a source excerpt', async (t) => {
    const dir = makeTempDir(t);
    const filePath = path.join(dir, 'recent-context.json');
    fs.writeFileSync(filePath, '{"contact":"陳大文", bad}');

    const originalParse = JSON.parse;
    JSON.parse = () => {
      throw new SyntaxError(
        'Unexpected token \'b\', ..."contact":"陳大文", bad"... is not valid JSON',
      );
    };
    let result;
    let lines;
    try {
      lines = await captureConsole(() => {
        result = readJsonFile(filePath);
      });
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(result.ok, false);
    assert.equal(result.corrupt, true);
    const all = lines.join('\n');
    assert.match(all, /corrupt json file/);
    assert.match(all, /invalid JSON/);
    assert.doesNotMatch(all, /陳大文/);
    assert.doesNotMatch(all, /bad/);
  });

  it('logs only numeric location info and never excerpts for malformed JSON files', async (t) => {
    const dir = makeTempDir(t);
    const filePath = path.join(dir, 'bot-contact-names.json');
    fs.writeFileSync(filePath, '{"85261234567":"陳大文",');

    const originalParse = JSON.parse;
    JSON.parse = () => {
      throw new SyntaxError(
        'Expected double-quoted property name in JSON at position 15 (line 1 column 16) ..."陳大文"',
      );
    };
    let result;
    let lines;
    try {
      lines = await captureConsole(() => {
        result = readJsonFile(filePath);
      });
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(result.ok, false);
    assert.equal(result.corrupt, true);
    const all = lines.join('\n');
    assert.match(all, /corrupt json file/);
    assert.match(all, /invalid JSON at position 15 \(line 1 column 16\)/);
    assert.doesNotMatch(all, /陳大文/);
    assert.doesNotMatch(all, /85261234567/);
  });
});

describe('json-store durability and permissions', () => {
  it('creates missing parent directories with 0700 and writes files with 0600', (t) => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir(t, 'json-store-perms-');
    const filePath = path.join(dir, 'nested', 'deeper', 'state.json');
    writeJsonFileAtomic(filePath, { ok: true }, { mode: 0o600, durable: true });
    assert.equal(modeOf(path.join(dir, 'nested')), 0o700);
    assert.equal(modeOf(path.join(dir, 'nested', 'deeper')), 0o700);
    assert.equal(modeOf(filePath), 0o600);
  });

  it('fsyncs both the file and its parent directory when durable', (t) => {
    const dir = makeTempDir(t, 'json-store-durable-');
    const filePath = path.join(dir, 'state.json');
    let syncs = 0;
    const original = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      syncs += 1;
      return original(fd);
    });
    writeJsonFileAtomic(filePath, { ok: true }, { mode: 0o600, durable: true });
    assert.equal(syncs, process.platform === 'win32' ? 1 : 2);
  });

  it('distinguishes ENOENT from corrupt JSON and tightens existing file permissions', (t) => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir(t, 'json-store-corrupt-');
    const missing = path.join(dir, 'missing.json');
    const missingRead = readJsonFile(missing, { mode: 0o600 });
    assert.equal(missingRead.ok, true);
    assert.equal(missingRead.exists, false);
    assert.equal(missingRead.corrupt, false);

    const corrupt = path.join(dir, 'state.json');
    fs.writeFileSync(corrupt, '{not json', { mode: 0o644 });
    fs.chmodSync(corrupt, 0o644);
    const corruptRead = readJsonFile(corrupt, { mode: 0o600 });
    assert.equal(corruptRead.ok, false);
    assert.equal(corruptRead.corrupt, true);
    assert.equal(corruptRead.transient, false);
    assert.equal(modeOf(corrupt), 0o600);
    const backup = fs.readdirSync(dir).find((name) => name.startsWith('state.json.corrupt.'));
    assert.ok(backup);
    assert.equal(modeOf(path.join(dir, backup)), 0o600);
  });

  it('marks a corrupt recoverable store as degraded and distinguishes a clean missing file', (t) => {
    const dir = makeTempDir(t, 'recoverable-store-');
    const missingStore = createRecoverableJsonStore({
      filePath: path.join(dir, 'missing.json'),
      label: 'missing store',
      parse: (raw) => raw || {},
      empty: () => ({}),
      mergeRecovered() {},
      writeOptions: { mode: 0o600, durable: true },
    });
    const missingLoad = missingStore.load();
    assert.equal(missingLoad.exists, false);
    assert.equal(missingLoad.corrupt, false);
    assert.equal(missingStore.isCorrupt(), false);
    assert.equal(missingStore.isDegraded(), false);

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{bad');
    const corruptStore = createRecoverableJsonStore({
      filePath: corruptPath,
      label: 'corrupt store',
      parse: (raw) => raw || {},
      empty: () => ({}),
      mergeRecovered() {},
      writeOptions: { mode: 0o600, durable: true },
    });
    const corruptLoad = corruptStore.load();
    assert.equal(corruptLoad.exists, true);
    assert.equal(corruptLoad.corrupt, true);
    assert.equal(corruptStore.isCorrupt(), true);
    assert.equal(corruptStore.isDegraded(), true);
    corruptStore.write({ fixed: true });
    assert.equal(corruptStore.isCorrupt(), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(corruptPath, 'utf8')), { fixed: true });
  });
});

const PRIVATE_STORES = [
  {
    name: 'user-restored-chats',
    fileName: 'user-restored-chats.json',
    seed: JSON.stringify({ chatIds: [] }),
    createAndWrite(filePath) {
      const store = createUserRestoredChats({ filePath });
      store.record('85260001111@c.us');
    },
  },
  {
    name: 'review-queue',
    fileName: 'review-queue.json',
    seed: JSON.stringify({ items: {} }),
    createAndWrite(filePath) {
      const store = createReviewQueue({ filePath });
      store.add({
        pollId: 'poll-perms',
        messageId: 'msg-perms',
        chatId: '85260001111@c.us',
        resolved: false,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    },
  },
  {
    name: 'operator-mode',
    fileName: 'operator-mode.json',
    seed: JSON.stringify({ mode: 'auto' }),
    createAndWrite(filePath) {
      const store = createOperatorState({ env: {}, filePath });
      store.choose('guided');
    },
  },
  {
    name: 'llm-review-cooldown',
    fileName: 'llm-review-cooldown.json',
    seed: JSON.stringify({ lastReviewByChat: {} }),
    createAndWrite(filePath) {
      const store = createLlmReviewCooldownStore({
        filePath,
        env: { LLM_REVIEW_COOLDOWN_MS: '600000' },
      });
      store.set('85260001111@c.us', Date.now());
    },
  },
  {
    name: 'bot-contact-names',
    fileName: 'bot-contact-names.json',
    seed: JSON.stringify({ namesById: {} }),
    createAndWrite(filePath) {
      const store = createBotContactNames({ filePath });
      store.record(null, '85260001111', '（可疑推銷）');
    },
  },
  {
    name: 'block-log',
    fileName: 'blocks.jsonl',
    seed: '',
    createAndWrite(filePath) {
      appendBlockRecord(
        { chatId: '85260001111@c.us', digits: '85260001111', blocked: true },
        filePath,
      );
    },
  },
];

describe('PII and safety state files stay private', () => {
  for (const spec of PRIVATE_STORES) {
    it(`${spec.name} writes 0600 and tightens an existing loose file`, (t) => {
      if (process.platform === 'win32') return;
      const dir = makeTempDir(t, 'store-private-');
      const filePath = path.join(dir, spec.fileName);
      fs.writeFileSync(filePath, spec.seed, { mode: 0o644 });
      fs.chmodSync(filePath, 0o644);
      spec.createAndWrite(filePath);
      assert.equal(modeOf(filePath), 0o600);
    });
  }

  it('block-log creates missing parent directories with 0700', (t) => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir(t, 'block-log-dir-');
    const filePath = path.join(dir, 'nested', 'deeper', 'blocks.jsonl');
    appendBlockRecord(
      { chatId: '85260001111@c.us', digits: '85260001111', blocked: true },
      filePath,
    );
    assert.equal(modeOf(path.join(dir, 'nested')), 0o700);
    assert.equal(modeOf(path.join(dir, 'nested', 'deeper')), 0o700);
    assert.equal(modeOf(filePath), 0o600);
  });
});
