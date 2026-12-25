'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readRecentBlockRecords } = require('./block-log');

it('reads large UTF-8 JSONL backwards without splitting multibyte characters', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');

  const emojiLine = `${JSON.stringify({ msg: '😀電話', n: 2 })}\n`;
  const emojiOffset = Buffer.from(emojiLine, 'utf8').indexOf('😀', 0, 'utf8');
  const fillerLen = 65534 - emojiOffset;
  const parts = [Buffer.from(`${'x'.repeat(fillerLen - 1)}\n`, 'utf8')];
  parts.push(Buffer.from(emojiLine, 'utf8'));
  parts.push(Buffer.from('not-json\n', 'utf8'));
  for (const n of [3, 4, 5]) {
    parts.push(Buffer.from(`${JSON.stringify({ msg: `中文${n}`, n })}\n`, 'utf8'));
  }
  parts.push(Buffer.from('{"truncated":', 'utf8'));
  fs.writeFileSync(file, Buffer.concat(parts));
  assert.ok(fs.statSync(file).size > 64 * 1024);

  const rows = readRecentBlockRecords(5, file);
  assert.deepEqual(rows.map((row) => row.n), [2, 3, 4, 5]);
  assert.equal(rows[0].msg, '😀電話');
  assert.deepEqual(readRecentBlockRecords(2, file).map((row) => row.n), [4, 5]);
});

it('loadRecentBlocksForCommands stops reading older chunks once limit active records are found', (t) => {
  const { appendBlockRecord } = require('./block-log');
  const { loadRecentBlocksForCommands, resolveUnblockCommand } = require('./operator-commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const env = { BLOCK_LOG_PATH: file };

  appendBlockRecord({ chatId: 'oldest@c.us', digits: '85290000001', blocked: true }, file);
  const padding = 'x'.repeat(512);
  for (let i = 0; i < 160; i += 1) {
    appendBlockRecord({ chatId: `pad-${i}@c.us`, digits: `8529100${String(i).padStart(4, '0')}`, blocked: false, pad: padding }, file);
  }
  appendBlockRecord({ chatId: 'reverted@c.us', digits: '85290000002', blocked: true }, file);
  appendBlockRecord({ chatId: 'reverted@c.us', digits: '85290000002', unblocked: true }, file);
  appendBlockRecord({ chatId: 'active-1@c.us', digits: '85290000003', blocked: true }, file);
  appendBlockRecord({ chatId: 'active-2@c.us', digits: '85290000004', blocked: true }, file);

  assert.ok(fs.statSync(file).size > 64 * 1024);

  let readCalls = 0;
  const origReadSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    readCalls += 1;
    return origReadSync.apply(fs, args);
  });

  const recent = loadRecentBlocksForCommands(env, 2);
  assert.deepEqual(recent.map((row) => row.chatId), ['active-1@c.us', 'active-2@c.us']);
  assert.equal(readCalls, 1);

  const target = resolveUnblockCommand('85290000001', { env });
  assert.equal(target.kind, 'record');
  assert.equal(target.record.chatId, 'oldest@c.us');
});

it('prunes expired block-log records atomically while keeping recent history and 0600 permissions', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const lines = [
    JSON.stringify({ chatId: 'old@c.us', at: new Date(now - 10 * day).toISOString(), blocked: true }),
    JSON.stringify({ chatId: 'old@c.us', at: new Date(now - 9 * day).toISOString(), blocked: false, unblocked: true }),
    'not-json',
    JSON.stringify({ chatId: 'legacy@c.us', at: 'not-a-date', blocked: true }),
    JSON.stringify({ chatId: 'recent@c.us', at: new Date(now - day).toISOString(), blocked: true }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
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
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
});

it('keeps an expired latest active block discoverable while pruning superseded and unblocked history', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const { loadRecentBlocksForCommands, resolveUnblockCommand } = require('./operator-commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-active-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const lines = [
    JSON.stringify({ chatId: 'kept@c.us', digits: '85290000111', blockId: 'old', at: new Date(now - 120 * day).toISOString(), blocked: true }),
    JSON.stringify({ chatId: 'kept@c.us', digits: '85290000111', blockId: 'latest', at: new Date(now - 100 * day).toISOString(), blocked: true }),
    JSON.stringify({ chatId: 'unblocked@c.us', digits: '85290000222', at: new Date(now - 120 * day).toISOString(), blocked: true }),
    JSON.stringify({ chatId: 'unblocked@c.us', digits: '85290000222', at: new Date(now - 110 * day).toISOString(), blocked: false, unblocked: true }),
    JSON.stringify({ chatId: 'recent@c.us', digits: '85290000333', at: new Date(now - day).toISOString(), blocked: true }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, true);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.chatId, row.blockId || null]),
    [
      ['kept@c.us', 'latest'],
      ['recent@c.us', null],
    ],
  );

  const env = { BLOCK_LOG_PATH: file };
  const recent = loadRecentBlocksForCommands(env, 10);
  assert.deepEqual(recent.map((row) => row.chatId), ['kept@c.us', 'recent@c.us']);
  const target = resolveUnblockCommand('85290000111', { env });
  assert.equal(target.kind, 'record');
  assert.equal(target.record.chatId, 'kept@c.us');
  assert.equal(target.record.blockId, 'latest');
});

it('caps block-log bytes from the oldest end and preserves the newest record', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const records = [1, 2, 3].map((n) => ({
    chatId: `c${n}@c.us`,
    at: new Date(now).toISOString(),
    pad: 'x'.repeat(50),
  }));
  const lines = records.map((record) => JSON.stringify(record));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const size = (i) => Buffer.byteLength(`${lines[i]}\n`, 'utf8');
  const maxBytes = size(1) + size(2);

  const result = pruneBlockLog(file, { maxAgeMs: 0, maxBytes, now });
  assert.equal(result.pruned, true);
  assert.equal(result.after, 2);
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), [
    'c2@c.us',
    'c3@c.us',
  ]);
  const keptText = fs.readFileSync(file, 'utf8');
  assert.ok(Buffer.byteLength(keptText, 'utf8') <= maxBytes);
});

it('returns empty prune summary for a missing log and rejects non-file reads', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, 'missing.jsonl');
  const summary = pruneBlockLog(missing, { maxAgeMs: 1000, now: Date.now() });
  assert.equal(summary.pruned, false);
  assert.equal(summary.before, 0);
  assert.equal(summary.after, 0);
  assert.throws(() => pruneBlockLog(dir, { maxAgeMs: 1000, now: Date.now() }));
});

it('derives BLOCK_LOG_RETENTION_DAYS with a 90-day default and 0 to keep all', () => {
  const { blockLogRetentionMs, DEFAULT_BLOCK_LOG_RETENTION_DAYS } = require('./block-log');
  const day = 24 * 60 * 60 * 1000;
  assert.equal(DEFAULT_BLOCK_LOG_RETENTION_DAYS, 90);
  assert.equal(blockLogRetentionMs({}), 90 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '7' }), 7 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '0' }), 0);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: 'bad' }), 90 * day);
  assert.equal(blockLogRetentionMs({ BLOCK_LOG_RETENTION_DAYS: '-3' }), 90 * day);
});

it('appendBlockRecord automatically prunes records older than BLOCK_LOG_RETENTION_DAYS', (t) => {
  const { appendBlockRecord, pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-auto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const previous = process.env.BLOCK_LOG_RETENTION_DAYS;
  process.env.BLOCK_LOG_RETENTION_DAYS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.BLOCK_LOG_RETENTION_DAYS;
    else process.env.BLOCK_LOG_RETENTION_DAYS = previous;
  });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  fs.writeFileSync(
    file,
    `${JSON.stringify({ chatId: 'old@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true })}\n` +
      `${JSON.stringify({ chatId: 'fresh@c.us', at: new Date(now).toISOString(), blocked: true })}\n`,
  );

  appendBlockRecord({ chatId: 'new@c.us', at: new Date(now).toISOString(), blocked: true }, file);
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), [
    'fresh@c.us',
    'new@c.us',
  ]);

  const beforeFail = fs.readFileSync(file, 'utf8');
  t.mock.method(fs, 'renameSync', () => {
    const err = new Error('EIO');
    err.code = 'EIO';
    throw err;
  });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ chatId: 'old2@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true })}\n${beforeFail}`,
  );
  const withOld = fs.readFileSync(file, 'utf8');
  assert.throws(() => pruneBlockLog(file, { maxAgeMs: day, now }), /EIO/);
  assert.equal(fs.readFileSync(file, 'utf8'), withOld);
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
});

it('appendBlockRecord accepts an env option for the default path and retention pruning', (t) => {
  const { appendBlockRecord } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-env-option-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const env = { BLOCK_LOG_PATH: file, BLOCK_LOG_RETENTION_DAYS: '1' };
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  fs.writeFileSync(
    file,
    `${JSON.stringify({ chatId: 'old@c.us', at: new Date(now - 2 * day).toISOString(), blocked: false, unblocked: true })}\n`,
  );

  appendBlockRecord(
    { chatId: 'new@c.us', at: new Date(now).toISOString(), blocked: true },
    undefined,
    { env },
  );
  assert.deepEqual(readRecentBlockRecords(20, file).map((row) => row.chatId), ['new@c.us']);
});

it('keeps Account A expired active block when Account B blocks and unblocks the same chat', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-multi-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  const lines = [
    JSON.stringify({ accountId: 'account-a', chatId, at: new Date(now - 120 * day).toISOString(), blocked: true }),
    JSON.stringify({ accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: true }),
    JSON.stringify({ accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: false, unblocked: true }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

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
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-multi-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  const lines = [
    JSON.stringify({ accountId: 'account-a', chatId, at: new Date(now - 120 * day).toISOString(), blocked: true }),
    JSON.stringify({ accountId: 'account-a', chatId, at: new Date(now - 100 * day).toISOString(), blocked: false, unblocked: true }),
    JSON.stringify({ accountId: 'account-b', chatId, at: new Date(now - 110 * day).toISOString(), blocked: true }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

  const result = pruneBlockLog(file, { maxAgeMs: 90 * day, now });
  assert.equal(result.pruned, true);
  assert.deepEqual(
    readRecentBlockRecords(20, file).map((row) => [row.accountId, row.chatId, row.blocked]),
    [['account-b', chatId, true]],
  );
});

it('keeps a legacy unscoped active block separate from Account B unblock on the same chat', (t) => {
  const { pruneBlockLog } = require('./block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-log-legacy-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.jsonl');
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const chatId = '85291234567@c.us';
  const lines = [
    JSON.stringify({ chatId, at: new Date(now - 120 * day).toISOString(), blocked: true }),
    JSON.stringify({ accountId: 'account-b', chatId, at: new Date(now - 11 * day).toISOString(), blocked: true }),
    JSON.stringify({ accountId: 'account-b', chatId, at: new Date(now - 10 * day).toISOString(), blocked: false, unblocked: true }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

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
