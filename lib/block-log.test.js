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
