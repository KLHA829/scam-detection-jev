// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');

function defaultBlockLogPath(env = process.env) {
  if (env && env.BLOCK_LOG_PATH) return env.BLOCK_LOG_PATH;
  return path.join(process.cwd(), 'blocks.jsonl');
}

function ensurePrivateDir(dirPath) {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {}
  }
}

function tightenPrivateMode(fd) {
  if (process.platform === 'win32') return;
  try {
    fs.fchmodSync(fd, 0o600);
  } catch {}
}

function appendBlockRecord(record, filePath = defaultBlockLogPath()) {
  ensurePrivateDir(path.dirname(filePath));
  const fd = fs.openSync(filePath, 'a+', 0o600);
  try {
    tightenPrivateMode(fd);
    const { size } = fs.fstatSync(fd);
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    const buffer = Buffer.from(`${prefix}${JSON.stringify(record)}\n`, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

function scanBlockRecordsBackward(filePath, onRecord) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  try {
    tightenPrivateMode(fd);
    const size = fs.fstatSync(fd).size;
    let remainder = Buffer.alloc(0);
    let end = size;
    let keepGoing = true;
    const takeLine = (bytes, offset) => {
      const trimmed = bytes.toString('utf8').trim();
      if (!trimmed) return true;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return true;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
      return onRecord(parsed, offset) !== false;
    };
    while (end > 0 && keepGoing) {
      const start = Math.max(0, end - 64 * 1024);
      const length = end - start;
      const chunk = Buffer.alloc(length);
      const read = fs.readSync(fd, chunk, 0, length, start);
      const data = Buffer.concat([chunk.subarray(0, read), remainder]);
      let lineStart = data.length;
      for (let i = data.length - 1; i >= 0 && keepGoing; i -= 1) {
        if (data[i] !== 0x0a) continue;
        keepGoing = takeLine(data.subarray(i + 1, lineStart), start + i + 1);
        lineStart = i;
      }
      remainder = Buffer.from(data.subarray(0, lineStart));
      end = start;
    }
    if (end === 0 && keepGoing && remainder.length) takeLine(remainder, 0);
  } finally {
    fs.closeSync(fd);
  }
}

function readRecentBlockRecords(limit = 20, filePath = defaultBlockLogPath()) {
  const rawLimit = Number(limit);
  const max = Number.isFinite(rawLimit)
    ? Math.max(1, rawLimit || 20)
    : rawLimit === Infinity
      ? Infinity
      : 20;
  const rows = [];
  scanBlockRecordsBackward(filePath, (row) => {
    rows.push(row);
    return rows.length < max;
  });
  return rows.reverse();
}

module.exports = {
  defaultBlockLogPath,
  appendBlockRecord,
  readRecentBlockRecords,
  scanBlockRecordsBackward,
};
