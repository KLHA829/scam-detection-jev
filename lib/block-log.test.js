'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendBlockRecord, readRecentBlockRecords, scanBlockRecordsBackward } = require('./store/block-log');
const { openStateDb, withDb } = require('./store/db');

const KEEP_ALL = { BLOCK_LOG_RETENTION_DAYS: '0' };

function seed(file, record, env = {}) {
  appendBlockRecord(record, file, { env: { BOT_STATE_DB_PATH: file, ...KEEP_ALL, ...env } });
}

function insertRawRow(file, jsonText) {
  withDb(file, (db) => {
    db.prepare(
      'INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)',
    ).run(null, null, null, 0, jsonText);
  });
}

it('reads large multibyte records backwards and stops when the callback returns false', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');

  seed(file, { msg: '😀電話', n: 2 });
  for (const n of [3, 4, 5]) seed(file, { msg: `中文${n}`, n });
  // Malformed rows are skipped by readers and removed by pruning.
  insertRawRow(file, 'not-json');
  insertRawRow(file, '{"truncated":');

  const rows = readRecentBlockRecords(5, file);
  assert.deepEqual(rows.map((row) => row.n), [2, 3, 4, 5]);
  assert.equal(rows[0].msg, '😀電話');
  assert.deepEqual(readRecentBlockRecords(2, file).map((row) => row.n), [4, 5]);

  const seen = [];
  scanBlockRecordsBackward(file, (record, id) => {
    seen.push({ n: record.n, id });
    return false;
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].n, 5);
  assert.equal(typeof seen[0].id, 'number');
  assert.ok(seen[0].id > 0);
});

it('loadRecentBlocksForCommands serves recent active records and resolves older explicit numbers', (t) => {
  const { appendBlockRecord: append } = require('./store/block-log');
  const { loadRecentBlocksForCommands, resolveUnblockCommand } = require('./operator/commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const env = { BOT_STATE_DB_PATH: file, BLOCK_LOG_RETENTION_DAYS: '0' };

  append({ chatId: 'oldest@c.us', digits: '85290000001', blocked: true }, file, { env });
  const padding = 'x'.repeat(512);
  for (let i = 0; i < 160; i += 1) {
    append({ chatId: `pad-${i}@c.us`, digits: `8529100${String(i).padStart(4, '0')}`, blocked: false, pad: padding }, file, { env });
  }
  append({ chatId: 'reverted@c.us', digits: '85290000002', blocked: true }, file, { env });
  append({ chatId: 'reverted@c.us', digits: '85290000002', unblocked: true }, file, { env });
  append({ chatId: 'active-1@c.us', digits: '85290000003', blocked: true }, file, { env });
  append({ chatId: 'active-2@c.us', digits: '85290000004', blocked: true }, file, { env });

  const recent = loadRecentBlocksForCommands(env, 2);
  assert.deepEqual(recent.map((row) => row.chatId), ['active-1@c.us', 'active-2@c.us']);

  const target = resolveUnblockCommand('85290000001', { env });
  assert.equal(target.kind, 'record');
  assert.equal(target.record.chatId, 'oldest@c.us');
});

it('prunes expired block-log records while keeping recent history, 0600 permissions, and removing malformed rows', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  seed(file, { chatId: 'old@c.us', at: new Date(now - 10 * day).toISOString(), blocked: true });
  seed(file, { chatId: 'old@c.us', at: new Date(now - 9 * day).toISOString(), blocked: false, unblocked: true });
  seed(file, { chatId: 'legacy@c.us', at: 'not-a-date', blocked: true });
  seed(file, { chatId: 'recent@c.us', at: new Date(now - day).toISOString(), blocked: true });
  insertRawRow(file, 'not-json');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o644);

  const result = pruneBlockLog(file, { maxAgeMs: 5 * day, now });
  assert.equal(result.pruned, true);
  assert.equal(result.before, 5);
  assert.equal(result.after, 2);
  assert.equal(result.removed, 3);
  assert.ok(result.bytesBefore > result.bytesAfter);
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), [
    'legacy@c.us',
    'recent@c.us',
  ]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

it('keeps an expired latest active block discoverable while pruning superseded and unblocked history', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const { loadRecentBlocksForCommands, resolveUnblockCommand } = require('./operator/commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-active-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  seed(file, { chatId: 'kept@c.us', digits: '85290000111', blockId: 'old', at: new Date(now - 120 * day).toISOString(), blocked: true });
  seed(file, { chatId: 'kept@c.us', digits: '85290000111', blockId: 'latest', at: new Date(now - 100 * day).toISOString(), blocked: true });
  seed(file, { chatId: 'unblocked@c.us', digits: '85290000222', at: new Date(now - 120 * day).toISOString(), blocked: true });
  seed(file, { chatId: 'unblocked@c.us', digits: '85290000222', at: new Date(now - 110 * day).toISOString(), blocked: false, unblocked: true });
  seed(file, { chatId: 'recent@c.us', digits: '85290000333', at: new Date(now - day).toISOString(), blocked: true });

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, true);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.chatId, row.blockId || null]),
    [
      ['kept@c.us', 'latest'],
      ['recent@c.us', null],
    ],
  );

  const env = { BOT_STATE_DB_PATH: file };
  const recent = loadRecentBlocksForCommands(env, 10);
  assert.deepEqual(recent.map((row) => row.chatId), ['kept@c.us', 'recent@c.us']);
  const target = resolveUnblockCommand('85290000111', { env });
  assert.equal(target.kind, 'record');
  assert.equal(target.record.chatId, 'kept@c.us');
  assert.equal(target.record.blockId, 'latest');
});

it('caps block-log bytes from the oldest end and preserves the newest record', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const records = [1, 2, 3].map((n) => ({
    chatId: `c${n}@c.us`,
    at: new Date(now).toISOString(),
    pad: 'x'.repeat(50),
  }));
  for (const record of records) seed(file, record);
  const lines = records.map((record) => JSON.stringify(record));
  const size = (i) => Buffer.byteLength(`${lines[i]}\n`, 'utf8');
  const maxBytes = size(1) + size(2);

  const result = pruneBlockLog(file, { maxAgeMs: 0, maxBytes, now });
  assert.equal(result.pruned, true);
  assert.equal(result.after, 2);
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), [
    'c2@c.us',
    'c3@c.us',
  ]);
  assert.ok(result.bytesAfter <= maxBytes);
});

it('returns empty prune summary for a missing log and rejects non-file reads', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, 'missing.db');
  const summary = pruneBlockLog(missing, { maxAgeMs: 1000, now: Date.now() });
  assert.equal(summary.pruned, false);
  assert.equal(summary.before, 0);
  assert.equal(summary.after, 0);
  assert.throws(() => pruneBlockLog(dir, { maxAgeMs: 1000, now: Date.now() }));
});

it('derives BLOCK_LOG_RETENTION_DAYS with a 90-day default and 0 to keep all', () => {
  const { blockLogRetentionMs, DEFAULT_BLOCK_LOG_RETENTION_DAYS } = require('./store/block-log');
  const day = 24 * 60 * 60 * 1000;
  assert.equal(DEFAULT_BLOCK_LOG_RETENTION_DAYS, 90);
  assert.equal(blockLogRetentionMs({}), 90 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '7' }), 7 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '0' }), 0);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: 'bad' }), 90 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '-3' }), 90 * day);
});

it('uses the injected stateDb for block history when env points elsewhere', (t) => {
  const {
    loadRecentBlocksForCommands,
    resolveUnblockCommand,
    latestBlockChange,
  } = require('./operator/commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-injected-db-'));
  const sharedPath = path.join(dir, 'shared.db');
  const envPath = path.join(dir, 'env.db');
  const env = { BOT_STATE_DB_PATH: envPath, BLOCK_LOG_RETENTION_DAYS: '0' };
  const accountId = 'acct@c.us';
  const chatId = '85290001234@c.us';
  const db = openStateDb(sharedPath);
  t.after(() => {
    try { db.close(); } catch { /* best-effort close */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  appendBlockRecord({
    accountId,
    blockId: 'block-1',
    chatId,
    digits: '85290001234',
    blocked: true,
    at: new Date().toISOString(),
  }, db, { env });
  assert.equal(fs.existsSync(sharedPath), true);
  assert.equal(fs.existsSync(envPath), false);

  const rows = loadRecentBlocksForCommands(env, 20, { accountId, stateDb: db });
  assert.deepEqual(rows.map((row) => row.chatId), [chatId]);
  assert.equal(latestBlockChange(accountId, chatId, env, { stateDb: db })?.blockId, 'block-1');
  assert.equal(resolveUnblockCommand('85290001234', { env, accountId, stateDb: db }).kind, 'record');
  assert.deepEqual(loadRecentBlocksForCommands(env, 20, { accountId }), []);
  assert.equal(latestBlockChange(accountId, chatId, env), null);
});

it('appendBlockRecord automatically prunes records older than BLOCK_LOG_RETENTION_DAYS and leaves history intact on prune failure', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-auto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const previous = process.env.BLOCK_LOG_RETENTION_DAYS;
  process.env.BLOCK_LOG_RETENTION_DAYS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.BLOCK_LOG_RETENTION_DAYS;
    else process.env.BLOCK_LOG_RETENTION_DAYS = previous;
  });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  seed(file, { chatId: 'old@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true });
  seed(file, { chatId: 'fresh@c.us', at: new Date(now).toISOString(), blocked: true });

  appendBlockRecord({ chatId: 'new@c.us', at: new Date(now).toISOString(), blocked: true }, file);
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), [
    'fresh@c.us',
    'new@c.us',
  ]);

  seed(file, { chatId: 'old2@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true });
  const before = readRecentBlockRecords(20, file);
  const originalOpen = fs.openSync;
  fs.openSync = function failOpen(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(file)) {
      throw Object.assign(new Error('EACCES: injected prune open failure'), { code: 'EACCES' });
    }
    return originalOpen.call(this, target, ...rest);
  };
  try {
    assert.throws(() => pruneBlockLog(file, { maxAgeMs: day, now }), /state database is temporarily unavailable|EACCES/);
  } finally {
    fs.openSync = originalOpen;
  }
  assert.deepEqual(readRecentBlockRecords(20, file), before);
});

it('appendBlockRecord accepts an env option for the default path and retention pruning', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-env-option-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const env = { BOT_STATE_DB_PATH: file, BLOCK_LOG_RETENTION_DAYS: '1' };
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  appendBlockRecord(
    { chatId: 'old@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true },
    file,
    { env: { BOT_STATE_DB_PATH: file, BLOCK_LOG_RETENTION_DAYS: '0' } },
  );

  appendBlockRecord(
    { chatId: 'new@c.us', at: new Date(now).toISOString(), blocked: true },
    undefined,
    { env },
  );
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), ['new@c.us']);
});

it('keeps Account A expired active block when Account B blocks and unblocks the same chat', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-multi-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  seed(file, { accountId: 'account-a', chatId, at: new Date(now - 120 * day).toISOString(), blocked: true });
  seed(file, { accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: true });
  seed(file, { accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: false, unblocked: true });

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, false);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.accountId, row.chatId, row.blocked]),
    [
      ['account-a', chatId, true],
      ['account-b', chatId, true],
      ['account-b', chatId, false],
    ],
  );
});

it('prunes Account A block and unblock history once inactive while preserving Account B active block', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-multi-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  seed(file, { accountId: 'account-a', chatId, at: new Date(now - 120 * day).toISOString(), blocked: true });
  seed(file, { accountId: 'account-a', chatId, at: new Date(now - 100 * day).toISOString(), blocked: false, unblocked: true });
  seed(file, { accountId: 'account-b', chatId, at: new Date(now - 110 * day).toISOString(), blocked: true });

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, true);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.accountId, row.chatId, row.blocked]),
    [['account-b', chatId, true]],
  );
});

it('keeps a legacy unscoped active block separate from Account B unblock on the same chat', (t) => {
  const { pruneBlockLog } = require('./store/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-legacy-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bot-state.db');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  seed(file, { chatId, at: new Date(now - 120 * day).toISOString(), blocked: true });
  seed(file, { accountId: 'account-b', chatId, at: new Date(now - 11 * day).toISOString(), blocked: true });
  seed(file, { accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: false, unblocked: true });

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, false);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.accountId || null, row.chatId, row.blocked]),
    [
      [null, chatId, true],
      ['account-b', chatId, true],
      ['account-b', chatId, false],
    ],
  );
});
