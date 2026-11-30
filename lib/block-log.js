// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');

function defaultBlockLogPath(env = process.env) {
  if (env && env.BLOCK_LOG_PATH) return env.BLOCK_LOG_PATH;
  return path.join(process.cwd(), 'blocks.jsonl');
}

function appendBlockRecord(record, filePath = defaultBlockLogPath()) {
  const line = `${JSON.stringify(record)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line, 'utf8');
  return filePath;
}

function readRecentBlockRecords(limit = 20, filePath = defaultBlockLogPath()) {
  const max = Math.max(1, Number(limit) || 20);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const rows = [];
    let remainder = Buffer.alloc(0);
    let end = size;
    const takeLine = (bytes) => {
      const trimmed = bytes.toString('utf8').trim();
      if (!trimmed) return;
      try {
        rows.push(JSON.parse(trimmed));
      } catch {
        // skip corrupt lines
      }
    };
    while (end > 0 && rows.length < max) {
      const start = Math.max(0, end - 64 * 1024);
      const length = end - start;
      const chunk = Buffer.alloc(length);
      const read = fs.readSync(fd, chunk, 0, length, start);
      const data = Buffer.concat([chunk.subarray(0, read), remainder]);
      let lineStart = data.length;
      for (let i = data.length - 1; i >= 0 && rows.length < max; i -= 1) {
        if (data[i] !== 0x0a) continue;
        takeLine(data.subarray(i + 1, lineStart));
        lineStart = i;
      }
      remainder = Buffer.from(data.subarray(0, lineStart));
      end = start;
    }
    if (end === 0 && rows.length < max && remainder.length) takeLine(remainder);
    return rows.reverse();
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  defaultBlockLogPath,
  appendBlockRecord,
  readRecentBlockRecords,
};
