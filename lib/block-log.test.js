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
