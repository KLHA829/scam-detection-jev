// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeAccountId } = require('./account-scope');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BLOCK_LOG_RETENTION_DAYS = 90;

function defaultBlockLogPath(env = process.env) {
  if (env && env.BLOCK_LOG_PATH) return env.BLOCK_LOG_PATH;
  return path.join(process.cwd(), 'blocks.jsonl');
}

/**
 * `BLOCK_LOG_RETENTION_DAYS` in ms. Default 90 days; `0` disables age pruning;
 * invalid or negative values fall back to the default.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
function blockLogRetentionMs(env = process.env) {
  const raw = env && env.BLOCK_LOG_RETENTION_DAYS;
  if (raw == null || raw === '') return DEFAULT_BLOCK_LOG_RETENTION_DAYS * DAY_MS;
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) return DEFAULT_BLOCK_LOG_RETENTION_DAYS * DAY_MS;
  return Math.floor(days * DAY_MS);
}

/**
 * @param {any} record
 * @returns {number | null}
 */
function recordTimestampMs(record) {
  if (!record || typeof record !== 'object') return null;
  const raw = record.at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * @param {string} filePath
 * @param {string} text
 */
function writeBlockLogAtomic(filePath, text) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    tightenPrivateMode(fd);
    const buffer = Buffer.from(text, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch { /* best-effort close */ }
    }
    try {
      fs.unlinkSync(tmp);
    } catch { /* best-effort temp cleanup */ }
    throw err;
  }
}

/**
 * Atomically prune a JSONL block log by record age (`at`) and/or byte cap.
 * Expired/malformed lines are dropped; untimestamped legacy records are kept.
 * The latest active block record for each chat (with no later unblock or
 * uncertain record) is kept even when expired so the operator can still
 * unblock it; superseded and unblocked history is pruned. Recent records are
 * preserved (maxBytes trims from the oldest end) and the rewritten file keeps
 * private `0600` permissions.
 * @param {string} [filePath]
 * @param {{ maxAgeMs?: number, maxBytes?: number, now?: number | Date, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ filePath: string, before: number, after: number, removed: number, bytesBefore: number, bytesAfter: number, pruned: boolean }}
 */
function pruneBlockLog(
  filePath = defaultBlockLogPath(),
  { maxAgeMs, maxBytes, now = Date.now(), env = process.env } = {},
) {
  const summary = {
    filePath,
    before: 0,
    after: 0,
    removed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    pruned: false,
  };
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return summary;
    throw err;
  }
  const bytesBefore = Buffer.byteLength(rawText, 'utf8');
  const effectiveAgeMs =
    maxAgeMs != null && Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
      ? Math.floor(Number(maxAgeMs))
      : blockLogRetentionMs(env);
  const nowRaw = now instanceof Date ? now.getTime() : Number(now);
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
  const cutoff = effectiveAgeMs > 0 ? nowMs - effectiveAgeMs : null;
  const lines = rawText.split('\n');
  const rawRecords = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    rawRecords.push(line);
  }
  const entries = [];
  for (const line of rawRecords) {
    let parsed;
    try {
      parsed = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    entries.push({ line: line.trim(), record: parsed, timestamp: recordTimestampMs(parsed) });
  }
  const latestActiveByChat = new Map();
  entries.forEach(({ record }, index) => {
    const chatId = typeof record.chatId === 'string' && record.chatId ? record.chatId : null;
    if (!chatId) return;
    const key = `${normalizeAccountId(record.accountId) || ''}\0${chatId}`;
    const active = record.blocked !== false && record.unblocked !== true && !record.uncertain;
    if (active) latestActiveByChat.set(key, index);
    else latestActiveByChat.delete(key);
  });
  const kept = [];
  entries.forEach(({ line, record, timestamp }, index) => {
    if (cutoff != null && timestamp != null && timestamp < cutoff) {
      const chatId = typeof record.chatId === 'string' && record.chatId ? record.chatId : null;
      const key = chatId ? `${normalizeAccountId(record.accountId) || ''}\0${chatId}` : null;
      if (!key || latestActiveByChat.get(key) !== index) return;
    }
    kept.push(line);
  });
  const rawMaxBytes = Number(maxBytes);
  const byteCap =
    Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? Math.floor(rawMaxBytes) : 0;
  let selected = kept;
  if (byteCap > 0) {
    const tail = [];
    let total = 0;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const size = Buffer.byteLength(`${kept[i]}\n`, 'utf8');
      if (tail.length > 0 && total + size > byteCap) break;
      tail.push(kept[i]);
      total += size;
      if (total >= byteCap) break;
    }
    selected = tail.reverse();
  }
  const newText = selected.length ? `${selected.join('\n')}\n` : '';
  const bytesAfter = Buffer.byteLength(newText, 'utf8');
  const pruned = newText !== rawText;
  if (pruned) writeBlockLogAtomic(filePath, newText);
  summary.before = rawRecords.length;
  summary.after = selected.length;
  summary.removed = rawRecords.length - selected.length;
  summary.bytesBefore = bytesBefore;
  summary.bytesAfter = bytesAfter;
  summary.pruned = pruned;
  return summary;
}

function ensurePrivateDir(dirPath) {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch { /* best-effort chmod */ }
  }
}

function tightenPrivateMode(fd) {
  if (process.platform === 'win32') return;
  try {
    fs.fchmodSync(fd, 0o600);
  } catch { /* best-effort chmod */ }
}

/**
 * @param {{ env?: NodeJS.ProcessEnv } | NodeJS.ProcessEnv} [options]
 * @returns {NodeJS.ProcessEnv}
 */
function blockLogEnvFromOptions(options) {
  if (!options || typeof options !== 'object') return process.env;
  const candidate = /** @type {any} */ (options);
  if ('env' in candidate) {
    return candidate.env && typeof candidate.env === 'object' ? candidate.env : process.env;
  }
  return Object.keys(candidate).length > 0
    ? /** @type {NodeJS.ProcessEnv} */ (candidate)
    : process.env;
}

/**
 * @param {any} record
 * @param {string} [filePath]
 * @param {{ env?: NodeJS.ProcessEnv } | NodeJS.ProcessEnv} [options]
 */
function appendBlockRecord(record, filePath, options = {}) {
  const env = blockLogEnvFromOptions(options);
  const targetPath = filePath || defaultBlockLogPath(env);
  ensurePrivateDir(path.dirname(targetPath));
  const fd = fs.openSync(targetPath, 'a+', 0o600);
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
  try {
    pruneBlockLog(targetPath, { env });
  } catch { /* best-effort prune */ }
  return targetPath;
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
  DEFAULT_BLOCK_LOG_RETENTION_DAYS,
  blockLogRetentionMs,
  defaultBlockLogPath,
  appendBlockRecord,
  pruneBlockLog,
  readRecentBlockRecords,
  scanBlockRecordsBackward,
};
