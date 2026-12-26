// @ts-check
'use strict';

const fs = require('fs');
const { normalizeAccountId } = require('./store/account');
const { defaultBotStateDbPath, isStateDb, withDb } = require('./store/db');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BLOCK_LOG_RETENTION_DAYS = 90;

function defaultBlockLogPath(env = process.env) {
  return defaultBotStateDbPath(env);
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

/** @param {any} record */
function isActiveRecord(record) {
  return Boolean(record) && record.blocked !== false && record.unblocked !== true && !record.uncertain;
}

/** @param {any} db */
function assertDbOpen(db) {
  if (!db.isDegraded()) return;
  const err = new Error(
    db.isCorrupt() ? 'state database is corrupt' : 'state database is temporarily unavailable',
  );
  /** @type {any} */ (err).code = db.isCorrupt() ? 'STATE_DB_CORRUPT' : 'STATE_DB_DEGRADED';
  throw err;
}

/** @param {any} dbOrPath @param {NodeJS.ProcessEnv} env */
function resolveTarget(dbOrPath, env = process.env) {
  if (isStateDb(dbOrPath)) return dbOrPath;
  if (typeof dbOrPath === 'string' && dbOrPath) return dbOrPath;
  return defaultBotStateDbPath(env);
}

/** @param {any} record */
function serializedLine(record) {
  return `${JSON.stringify(record)}\n`;
}

/**
 * Prune block_log rows by record age (`at`) and/or byte cap. The latest active
 * block record for each `(account_id, chat_id)` is kept even when expired so the
 * operator can still unblock it; superseded and unblocked history is pruned.
 * Recent records are preserved (maxBytes trims from the oldest end).
 * @param {any} db
 * @param {{ maxAgeMs?: number, maxBytes?: number, now?: number | Date, env?: NodeJS.ProcessEnv }} options
 */
function pruneInDb(db, { maxAgeMs, maxBytes, now = Date.now(), env = process.env } = {}) {
  const rows = db.prepare(
    'SELECT id, account_id, chat_id, at_ms, active, data_json FROM block_log ORDER BY id ASC',
  ).all();
  const effectiveAgeMs =
    maxAgeMs != null && Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
      ? Math.floor(Number(maxAgeMs))
      : blockLogRetentionMs(env);
  const nowRaw = now instanceof Date ? now.getTime() : Number(now);
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
  const cutoff = effectiveAgeMs > 0 ? nowMs - effectiveAgeMs : null;

  const entries = [];
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(String(row.data_json));
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    entries.push({
      id: Number(row.id),
      record,
      timestamp: recordTimestampMs(record),
    });
  }

  const latestActiveByChat = new Map();
  for (const entry of entries) {
    const chatId = typeof entry.record.chatId === 'string' && entry.record.chatId
      ? entry.record.chatId
      : null;
    if (!chatId) continue;
    const key = `${normalizeAccountId(entry.record.accountId) || ''}\0${chatId}`;
    if (isActiveRecord(entry.record)) latestActiveByChat.set(key, entry.id);
    else latestActiveByChat.delete(key);
  }

  const kept = [];
  for (const entry of entries) {
    if (cutoff != null && entry.timestamp != null && entry.timestamp < cutoff) {
      const chatId = typeof entry.record.chatId === 'string' && entry.record.chatId
        ? entry.record.chatId
        : null;
      const key = chatId ? `${normalizeAccountId(entry.record.accountId) || ''}\0${chatId}` : null;
      if (!key || latestActiveByChat.get(key) !== entry.id) continue;
    }
    kept.push(entry);
  }

  const rawMaxBytes = Number(maxBytes);
  const byteCap = Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? Math.floor(rawMaxBytes) : 0;
  let selected = kept;
  if (byteCap > 0) {
    const tail = [];
    let total = 0;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const size = Buffer.byteLength(serializedLine(kept[i].record), 'utf8');
      if (tail.length > 0 && total + size > byteCap) break;
      tail.push(kept[i]);
      total += size;
      if (total >= byteCap) break;
    }
    selected = tail.reverse();
  }

  const selectedIds = new Set(selected.map((entry) => entry.id));
  const droppedIds = rows
    .map((row) => Number(row.id))
    .filter((id) => !selectedIds.has(id));
  if (droppedIds.length > 0) {
    const del = db.prepare('DELETE FROM block_log WHERE id = ?');
    for (const id of droppedIds) del.run(id);
  }
  const bytesBefore = rows.reduce((sum, row) => {
    try {
      return sum + Buffer.byteLength(serializedLine(JSON.parse(String(row.data_json))), 'utf8');
    } catch {
      return sum + Buffer.byteLength(`${String(row.data_json)}\n`, 'utf8');
    }
  }, 0);
  const bytesAfter = selected.reduce(
    (sum, entry) => sum + Buffer.byteLength(serializedLine(entry.record), 'utf8'),
    0,
  );
  return {
    before: rows.length,
    after: selected.length,
    removed: rows.length - selected.length,
    bytesBefore,
    bytesAfter,
    pruned: droppedIds.length > 0,
  };
}

/**
 * Atomically prune the SQLite block log by record age (`at`) and/or byte cap.
 * @param {any} [dbOrPath]
 * @param {{ maxAgeMs?: number, maxBytes?: number, now?: number | Date, env?: NodeJS.ProcessEnv }} [options]
 */
function pruneBlockLog(
  dbOrPath = undefined,
  { maxAgeMs, maxBytes, now = Date.now(), env = process.env } = {},
) {
  const target = resolveTarget(dbOrPath, env);
  const filePath = isStateDb(target) ? target.path : String(target);
  if (!isStateDb(target) && !fs.existsSync(target)) {
    return { filePath, before: 0, after: 0, removed: 0, bytesBefore: 0, bytesAfter: 0, pruned: false };
  }
  return withDb(target, (db) => {
    assertDbOpen(db);
    const result = pruneInDb(db, { maxAgeMs, maxBytes, now, env });
    return { filePath, ...result };
  }, { env });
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
 * @param {any} [dbOrPath]
 * @param {{ env?: NodeJS.ProcessEnv } | NodeJS.ProcessEnv} [options]
 */
function appendBlockRecord(record, dbOrPath, options = {}) {
  const env = blockLogEnvFromOptions(options);
  const target = resolveTarget(dbOrPath, env);
  const targetPath = isStateDb(target) ? target.path : String(target);
  const rec = record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  const accountId = normalizeAccountId(rec.accountId) || null;
  const chatId = typeof rec.chatId === 'string' && rec.chatId ? rec.chatId : null;
  const atMs = recordTimestampMs(rec);
  const active = isActiveRecord(rec) ? 1 : 0;
  const dataJson = JSON.stringify(record === undefined ? null : record);
  withDb(target, (db) => {
    assertDbOpen(db);
    db.transaction(() => {
      db.prepare(
        'INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)',
      ).run(accountId, chatId, atMs, active, dataJson);
      try {
        pruneInDb(db, { env });
      } catch { /* best-effort prune */ }
    });
  }, { env });
  return targetPath;
}

/**
 * @param {any} dbOrPath
 * @param {(record: any, id: number) => any} onRecord
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
function scanBlockRecordsBackward(dbOrPath, onRecord, options = {}) {
  const env = options.env || process.env;
  const target = resolveTarget(dbOrPath, env);
  if (!isStateDb(target) && !fs.existsSync(target)) return;
  withDb(target, (db) => {
    assertDbOpen(db);
    if (typeof onRecord !== 'function') return;
    const stmt = db.prepare('SELECT id, data_json FROM block_log ORDER BY id DESC');
    for (const row of stmt.iterate()) {
      let parsed;
      try {
        parsed = JSON.parse(String(row.data_json));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (onRecord(parsed, Number(row.id)) === false) break;
    }
  }, { env });
}

/**
 * @param {number} [limit]
 * @param {any} [dbOrPath]
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
function readRecentBlockRecords(limit = 20, dbOrPath = undefined, options = {}) {
  const rawLimit = Number(limit);
  const max = Number.isFinite(rawLimit)
    ? Math.max(1, rawLimit || 20)
    : rawLimit === Infinity
      ? Infinity
      : 20;
  const rows = [];
  scanBlockRecordsBackward(dbOrPath, (row) => {
    rows.push(row);
    return rows.length < max;
  }, options);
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
