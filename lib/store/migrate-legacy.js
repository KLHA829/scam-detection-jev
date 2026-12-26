// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const log = require('../log');
const { MAX_ACCOUNTS, normalizeAccountId } = require('./account');
const { readMeta, writeMeta } = require('./db');

const LEGACY_IMPORTED_KEY = 'legacy_imported_at';
const MAX_ENTRIES = 5000;
const HISTORY_LIMIT = 40_000;
const EFFECTS = new Set(['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'deleteContactName']);

const CORRUPT_KEYS = {
  operatorMode: 'legacy_corrupt:operator-mode',
  reviewQueue: 'legacy_corrupt:review-queue',
  cooldown: 'legacy_corrupt:llm-review-cooldown',
  botContactNames: 'legacy_corrupt:bot-contact-names',
  userRestoredChats: 'legacy_corrupt:user-restored-chats',
  recentContext: 'legacy_corrupt:recent-context',
  bridgeCursor: 'legacy_corrupt:wa-bridge-cursor',
  inboundDecisions: 'legacy_corrupt:inbound-decisions',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} filePath @param {any} [mode] */
function backupCorruptFile(filePath, mode = 0o600) {
  const backup = `${filePath}.corrupt.${Date.now()}`;
  try {
    if (!fs.existsSync(filePath)) return backup;
    fs.copyFileSync(filePath, backup);
    if (mode != null && process.platform !== 'win32') {
      try { fs.chmodSync(backup, mode); } catch { /* best-effort chmod */ }
    }
  } catch { /* corrupt backup is best-effort */ }
  return backup;
}

/** @param {string} filePath */
function readLegacyText(filePath) {
  try {
    return { exists: true, text: fs.readFileSync(filePath, 'utf8'), transientError: null };
  } catch (err) {
    if (err && /** @type {any} */ (err).code === 'ENOENT') {
      return { exists: false, text: null, transientError: null };
    }
    return { exists: true, text: null, transientError: err };
  }
}

/**
 * @param {string} key
 * @param {string} filePath
 * @param {{ env: NodeJS.ProcessEnv, baseDir: string, onCorrupt?: (reason: string) => any }} opts
 */
function legacyPath(key, filePath, opts) {
  const env = opts.env || process.env;
  const base = opts.baseDir;
  switch (key) {
    case 'operator-mode':
      return env.OPERATOR_MODE_PATH || path.join(base, 'operator-mode.json');
    case 'review-queue':
      return env.REVIEW_QUEUE_PATH || path.join(base, 'review-queue.json');
    case 'llm-review-cooldown':
      return env.LLM_REVIEW_COOLDOWN_PATH || path.join(base, 'llm-review-cooldown.json');
    case 'bot-contact-names':
      return env.BOT_CONTACT_NAMES_PATH || path.join(base, 'bot-contact-names.json');
    case 'user-restored-chats':
      return env.USER_RESTORED_CHATS_PATH || path.join(base, 'user-restored-chats.json');
    case 'recent-context':
      return env.RECENT_CONTEXT_PATH || path.join(base, 'recent-context.json');
    case 'wa-bridge-cursor':
      return env.WA_BRIDGE_CURSOR_PATH || path.join(base, 'wa-bridge-cursor.json');
    case 'blocks':
      return env.BLOCK_LOG_PATH || path.join(base, 'blocks.jsonl');
    default:
      return filePath;
  }
}

function validateChatIds(ids) {
  if (!Array.isArray(ids)) return { ok: false, malformed: false };
  const malformed = ids.some((id) => typeof id !== 'string' || id.length === 0);
  return { ok: true, malformed };
}

function validateBucket(bucket) {
  if (!isPlainObject(bucket) || !Object.hasOwn(bucket, 'chatIds')) {
    return { ok: false, malformed: false };
  }
  return validateChatIds(bucket.chatIds);
}

function validateRestoredChatsSchema(raw) {
  if (!isPlainObject(raw)) return { ok: false, malformed: false };
  const hasChatIds = Object.hasOwn(raw, 'chatIds');
  const hasByAccount = Object.hasOwn(raw, 'byAccount');
  if (hasChatIds && hasByAccount) return { ok: false, malformed: false };
  if (!hasChatIds && !hasByAccount) return { ok: false, malformed: false };
  let malformed = false;
  if (hasChatIds) {
    const result = validateChatIds(raw.chatIds);
    if (!result.ok) return { ok: false, malformed: false };
    malformed = result.malformed;
  }
  if (hasByAccount) {
    if (!isPlainObject(raw.byAccount)) return { ok: false, malformed: false };
    for (const [rawId, bucket] of Object.entries(raw.byAccount)) {
      if (!normalizeAccountId(rawId)) return { ok: false, malformed: false };
      const result = validateBucket(bucket);
      if (!result.ok) return { ok: false, malformed: false };
      malformed = malformed || result.malformed;
    }
  }
  return { ok: true, malformed };
}

function validKey(key) {
  return typeof key === 'string' && /^[\w-]{43}$/.test(key);
}

function validAttempt(row) {
  return row && validKey(row.key) && (row.aliasKey == null || validKey(row.aliasKey)) &&
    typeof row.accountId === 'string' && row.accountId &&
    typeof row.chatId === 'string' && row.chatId && typeof row.listName === 'string' &&
    (row.digits === null || (typeof row.digits === 'string' && /^\d+$/.test(row.digits))) &&
    typeof row.at === 'string' && Array.isArray(row.confirmed) &&
    (row.notified === undefined || typeof row.notified === 'boolean') &&
    row.confirmed.every((method) => EFFECTS.has(method)) &&
    (row.attempting === null || EFFECTS.has(row.attempting));
}

function parseLegacyChatIds(raw) {
  const ids = raw && raw.chatIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
}

function parseLegacyNames(raw) {
  const entries = raw && raw.namesById;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return [];
  return Object.entries(entries).filter(([key, name]) => key && typeof name === 'string');
}

function parseLegacyCooldown(raw) {
  if (!isPlainObject(raw)) return [];
  const entries = raw.lastReviewByChat;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return [];
  return Object.entries(entries)
    .map(([chatId, value]) => /** @type {[string, number]} */ ([chatId, Number(value)]))
    .filter(([chatId, value]) => Boolean(chatId) && Number.isFinite(value));
}

function parseLegacyQueueItems(raw) {
  if (!raw || typeof raw !== 'object' || !raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) {
    return [];
  }
  const out = [];
  for (const [pollId, item] of Object.entries(raw.items)) {
    if (isPlainObject(item)) out.push([pollId, item]);
  }
  return out;
}

function tableHasRows(db, tables) {
  for (const table of tables) {
    const row = db.prepare(`SELECT 1 AS present FROM ${table} LIMIT 1`).get();
    if (row) return true;
  }
  return false;
}

function insertOperatorMode(db, rows) {
  if (tableHasRows(db, ['operator_mode'])) return;
  const stmt = db.prepare(
    'INSERT INTO operator_mode (account_id, updated_at, data_json) VALUES (?, ?, ?)',
  );
  const now = Date.now();
  for (const [accountId, data] of rows) {
    stmt.run(accountId, now, JSON.stringify(data));
  }
}

function insertReviewItems(db, items) {
  if (tableHasRows(db, ['review_items'])) return;
  const stmt = db.prepare(
    'INSERT INTO review_items (poll_id, account_id, chat_id, message_id, kind, resolved, claimed, resolved_at, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const [pollId, item] of items) {
    stmt.run(
      pollId,
      normalizeAccountId(item.accountId) || null,
      typeof item.chatId === 'string' ? item.chatId : null,
      typeof item.messageId === 'string' ? item.messageId : null,
      typeof item.kind === 'string' ? item.kind : null,
      item.resolved ? 1 : 0,
      item.claimed ? 1 : 0,
      typeof item.resolvedAt === 'string' ? item.resolvedAt : null,
      typeof item.createdAt === 'string' ? item.createdAt : null,
      JSON.stringify(item),
    );
  }
}

function insertCooldowns(db, rows) {
  if (tableHasRows(db, ['llm_cooldowns'])) return;
  const stmt = db.prepare(
    'INSERT INTO llm_cooldowns (account_id, chat_id, last_review_ms) VALUES (?, ?, ?)',
  );
  for (const [accountId, entries] of rows) {
    for (const [chatId, ts] of entries) stmt.run(accountId, chatId, ts);
  }
}

function insertNames(db, rows) {
  if (tableHasRows(db, ['bot_contact_names'])) return;
  const stmt = db.prepare(
    'INSERT INTO bot_contact_names (account_id, contact_key, name, seq) VALUES (?, ?, ?, ?)',
  );
  let seq = 0;
  for (const [accountId, entries] of rows) {
    for (const [key, name] of entries) {
      seq += 1;
      stmt.run(accountId, key, name, seq);
    }
  }
}

function insertRestored(db, rows) {
  if (tableHasRows(db, ['user_restored_chats'])) return;
  const stmt = db.prepare(
    'INSERT INTO user_restored_chats (account_id, chat_id, seq) VALUES (?, ?, ?)',
  );
  let seq = 0;
  for (const [accountId, ids] of rows) {
    for (const chatId of ids) {
      seq += 1;
      stmt.run(accountId, chatId, seq);
    }
  }
}

function insertRecentContext(db, raw, accountId) {
  if (tableHasRows(db, ['recent_context'])) return;
  const stmt = db.prepare(
    'INSERT INTO recent_context (chat_id, account_id, seq, data_json) VALUES (?, ?, ?, ?)',
  );
  const chats = isPlainObject(raw) && Array.isArray(raw.chats) ? raw.chats : [];
  let seq = 0;
  for (const chat of chats) {
    if (!isPlainObject(chat)) continue;
    const chatId = typeof chat.chatId === 'string' ? chat.chatId.trim() : '';
    if (!chatId) continue;
    stmt.run(chatId, accountId, seq, JSON.stringify({ ...chat, chatId }));
    seq += 1;
  }
  if (accountId) {
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('recent_context.account_id', accountId);
  }
}

function insertBridgeState(db, state) {
  if (!tableHasRows(db, ['bridge_cursors', 'bridge_checkpoints', 'bridge_handled_self_ids'])) {
    const cursorStmt = db.prepare(
      'INSERT OR IGNORE INTO bridge_cursors (store_key, cursor_id, is_legacy_url) VALUES (?, ?, ?)',
    );
    for (const [key, id] of state.cursorsByStore) cursorStmt.run(key, id, 0);
    for (const [key, id] of state.cursorsByUrl) cursorStmt.run(key, id, 1);
    const checkpointStmt = db.prepare(
      'INSERT INTO bridge_checkpoints (store_key, owner, data_json) VALUES (?, ?, ?)',
    );
    for (const [key, checkpoint] of state.checkpoints) {
      checkpointStmt.run(key, checkpoint.owner, JSON.stringify(checkpoint));
    }
    const handledStmt = db.prepare(
      'INSERT OR IGNORE INTO bridge_handled_self_ids (message_id) VALUES (?)',
    );
    for (const id of state.handledSelfIds) handledStmt.run(id);
  }
}

function insertInboundState(db, state) {
  if (!tableHasRows(db, [
    'inbound_completed', 'inbound_pending', 'inbound_offered', 'inbound_revisions',
  ])) {
    const completedStmt = db.prepare('INSERT OR IGNORE INTO inbound_completed (key) VALUES (?)');
    for (const key of state.completed) completedStmt.run(key);
    const pendingStmt = db.prepare(
      'INSERT INTO inbound_pending (key, account_id, data_json) VALUES (?, ?, ?)',
    );
    for (const row of state.pending) {
      pendingStmt.run(row.key, row.accountId, JSON.stringify(row));
    }
    const offeredStmt = db.prepare(
      'INSERT OR IGNORE INTO inbound_offered (key, poll_id) VALUES (?, ?)',
    );
    for (const [key, pollId] of state.offered) offeredStmt.run(key, pollId);
    const revisionsStmt = db.prepare(
      'INSERT OR IGNORE INTO inbound_revisions (source, key) VALUES (?, ?)',
    );
    for (const [source, key] of state.revisions) revisionsStmt.run(source, key);
  }
}

function insertBlockLog(db, records) {
  if (tableHasRows(db, ['block_log'])) return;
  const stmt = db.prepare(
    'INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)',
  );
  for (const record of records) {
    const rawAt = record && typeof record === 'object' ? record.at : null;
    /** @type {number | null} */
    let atMs = null;
    if (typeof rawAt === 'number' && Number.isFinite(rawAt)) atMs = rawAt;
    else if (typeof rawAt === 'string' && rawAt.trim()) {
      const parsed = Date.parse(rawAt);
      if (Number.isFinite(parsed)) atMs = parsed;
    }
    const active = record.blocked !== false && record.unblocked !== true && !record.uncertain;
    stmt.run(
      normalizeAccountId(record.accountId) || null,
      typeof record.chatId === 'string' && record.chatId ? record.chatId : null,
      atMs,
      active ? 1 : 0,
      JSON.stringify(record),
    );
  }
}

/**
 * One-shot startup migration of legacy JSON/JSONL state files into the SQLite
 * state database. Legacy files are left untouched as read-only backups.
 * @param {any} stateDb
 * @param {{ env?: NodeJS.ProcessEnv, baseDir?: string, onCorrupt?: (reason: string) => any }} [options]
 */
function migrateLegacyStateFiles(stateDb, { env = process.env, baseDir, onCorrupt } = {}) {
  const summary = {
    imported: false,
    alreadyImported: false,
    degraded: false,
    migrated: /** @type {string[]} */ ([]),
    corrupt: /** @type {string[]} */ ([]),
    transientErrors: /** @type {string[]} */ ([]),
  };
  if (!stateDb || typeof stateDb.isDegraded !== 'function') {
    throw new Error('migrateLegacyStateFiles requires a stateDb handle');
  }
  if (stateDb.isDegraded() || stateDb.isCorrupt()) {
    log.error('skipping legacy state migration because the state database is unavailable');
    summary.degraded = true;
    return summary;
  }
  if (readMeta(stateDb, LEGACY_IMPORTED_KEY)) {
    summary.alreadyImported = true;
    return summary;
  }
  const base = baseDir || (stateDb.path && stateDb.path !== ':memory:'
    ? path.dirname(stateDb.path)
    : process.cwd());
  const opts = { env, baseDir: base, onCorrupt };
  const paths = {
    operatorMode: legacyPath('operator-mode', '', opts),
    reviewQueue: legacyPath('review-queue', '', opts),
    cooldown: legacyPath('llm-review-cooldown', '', opts),
    botContactNames: legacyPath('bot-contact-names', '', opts),
    userRestoredChats: legacyPath('user-restored-chats', '', opts),
    recentContext: legacyPath('recent-context', '', opts),
    cursor: legacyPath('wa-bridge-cursor', '', opts),
    blockLog: legacyPath('blocks', '', opts),
  };
  const inboundPath = `${paths.cursor}.inbound.json`;

  const corruptMarkers = /** @type {Array<[string, string]>} */ ([]);
  /** @param {string} name @param {string} filePath @param {string} reason */
  function markCorrupt(name, filePath, reason) {
    const backup = backupCorruptFile(filePath);
    log.error('legacy state file corrupt; failing closed', {
      file: filePath,
      reason,
      backup,
    });
    const key = CORRUPT_KEYS[/** @type {keyof typeof CORRUPT_KEYS} */ (name)];
    if (key) corruptMarkers.push([key, reason]);
    summary.corrupt.push(name);
    if (typeof onCorrupt === 'function') {
      try {
        const result = onCorrupt(reason);
        if (result && typeof result.catch === 'function') void result.catch(() => {});
      } catch { /* alert callbacks must not break migration */ }
    }
  }

  /** @param {string} filePath */
  function readJsonFileLegacy(filePath) {
    const read = readLegacyText(filePath);
    if (read.transientError) {
      return { exists: true, value: null, corrupt: false, transientError: read.transientError };
    }
    if (!read.exists) return { exists: false, value: null, corrupt: false, transientError: null };
    try {
      return { exists: true, value: JSON.parse(String(read.text)), corrupt: false, transientError: null };
    } catch {
      return { exists: true, value: null, corrupt: true, transientError: null };
    }
  }

  const TRANSIENT_SAFETY_KEYS = new Set(['operator-mode', 'user-restored-chats', 'inbound-decisions']);
  /** @param {string} name @param {string} key @param {string} filePath @param {any} err */
  function noteTransient(name, key, filePath, err) {
    log.error('legacy state file unreadable; keeping fail-closed state and retrying next boot', {
      store: name,
      file: filePath,
      reason: 'transient_read_error',
      error: err && err.message ? String(err.message) : String(err),
    });
    summary.degraded = true;
    summary.transientErrors.push(key);
    if (TRANSIENT_SAFETY_KEYS.has(key)) stateDb.markLegacyTransient?.(key);
  }

  /** @type {Array<[string, any]>} */
  const operatorRows = [];
  /** @type {Array<[string, any]>} */
  let queueItems = [];
  /** @type {Array<[string, Array<[string, number]>]>} */
  let cooldownRows = [];
  /** @type {Array<[string, Array<[string, string]>]>} */
  let namesRows = [];
  /** @type {Array<[string, string[]]>} */
  let restoredRows = [];
  /** @type {{ raw: any, accountId: string | null } | null} */
  let recentContext = null;
  /** @type {any} */
  let bridgeState = null;
  /** @type {any} */
  let inboundState = null;
  /** @type {any[]} */
  const blockRecords = [];

  // --- operator-mode.json ---
  {
    const filePath = paths.operatorMode;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('operatorMode', 'operator-mode', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('operatorMode', filePath, 'json_corrupt');
      else if (!isPlainObject(res.value)) markCorrupt('operatorMode', filePath, 'schema_invalid');
      else {
        const raw = res.value;
        if (Object.hasOwn(raw, 'byAccount')) {
          if (!isPlainObject(raw.byAccount)) {
            markCorrupt('operatorMode', filePath, 'schema_invalid');
          } else {
            const entries = Object.entries(raw.byAccount)
              .map(([id, data]) => [normalizeAccountId(id), data])
              .filter(([id, data]) => Boolean(id) && isPlainObject(data));
            for (const [id, data] of entries.slice(-MAX_ACCOUNTS)) {
              operatorRows.push([String(id), data]);
            }
          }
        } else {
          operatorRows.push(['', raw]);
        }
      }
    }
  }

  // --- review-queue.json ---
  {
    const filePath = paths.reviewQueue;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('reviewQueue', 'review-queue', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('reviewQueue', filePath, 'json_corrupt');
      else queueItems = parseLegacyQueueItems(res.value);
    }
  }

  // --- llm-review-cooldown.json ---
  {
    const filePath = paths.cooldown;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('cooldown', 'llm-review-cooldown', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('cooldown', filePath, 'json_corrupt');
      else if (isPlainObject(res.value) && isPlainObject(res.value.byAccount)) {
        for (const [rawId, bucket] of Object.entries(res.value.byAccount)) {
          const id = normalizeAccountId(rawId);
          if (!id) continue;
          cooldownRows.push([id, parseLegacyCooldown(bucket)]);
        }
      } else {
        cooldownRows = [['', parseLegacyCooldown(res.value)]];
      }
    }
  }

  // --- bot-contact-names.json ---
  {
    const filePath = paths.botContactNames;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('botContactNames', 'bot-contact-names', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('botContactNames', filePath, 'json_corrupt');
      else if (isPlainObject(res.value) && isPlainObject(res.value.byAccount)) {
        const entries = Object.entries(res.value.byAccount)
          .map(([rawId, bucket]) => [normalizeAccountId(rawId), bucket])
          .filter(([id]) => Boolean(id));
        for (const [id, bucket] of entries.slice(-MAX_ACCOUNTS)) {
          namesRows.push([String(id), parseLegacyNames(bucket).slice(-MAX_ENTRIES)]);
        }
      } else {
        namesRows = [['', parseLegacyNames(res.value).slice(-MAX_ENTRIES)]];
      }
    }
  }

  // --- user-restored-chats.json ---
  {
    const filePath = paths.userRestoredChats;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('userRestoredChats', 'user-restored-chats', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('userRestoredChats', filePath, 'json_corrupt');
      else {
        const validation = validateRestoredChatsSchema(res.value);
        if (!validation.ok) {
          markCorrupt('userRestoredChats', filePath, 'schema_invalid');
        } else {
          if (validation.malformed) markCorrupt('userRestoredChats', filePath, 'schema_malformed');
          const raw = res.value;
          if (isPlainObject(raw.byAccount)) {
            const entries = Object.entries(raw.byAccount)
              .map(([rawId, bucket]) => [normalizeAccountId(rawId), bucket])
              .filter(([id]) => Boolean(id));
            for (const [id, bucket] of entries.slice(-MAX_ACCOUNTS)) {
              restoredRows.push([String(id), parseLegacyChatIds(bucket).slice(-MAX_ENTRIES)]);
            }
          } else {
            restoredRows = [['', parseLegacyChatIds(raw).slice(-MAX_ENTRIES)]];
          }
        }
      }
    }
  }

  // --- recent-context.json ---
  {
    const filePath = paths.recentContext;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('recentContext', 'recent-context', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('recentContext', filePath, 'json_corrupt');
      else if (isPlainObject(res.value)) {
        const accountId = typeof res.value.accountId === 'string' && res.value.accountId.trim()
          ? res.value.accountId.trim()
          : null;
        recentContext = { raw: res.value, accountId };
      }
    }
  }

  // --- wa-bridge-cursor.json ---
  {
    const filePath = paths.cursor;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('cursor', 'wa-bridge-cursor', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('bridgeCursor', filePath, 'json_corrupt');
      else {
        const raw = isPlainObject(res.value) ? res.value : {};
        const cursorsByStore = [];
        const cursorsByUrl = [];
        if (isPlainObject(raw.cursorsByStore)) {
          for (const [key, id] of Object.entries(raw.cursorsByStore)) {
            if (key && typeof id === 'string' && id) cursorsByStore.push([key, id]);
          }
        }
        if (isPlainObject(raw.cursorsByUrl)) {
          for (const [key, id] of Object.entries(raw.cursorsByUrl)) {
            if (key && typeof id === 'string' && id) cursorsByUrl.push([key, id]);
          }
        }
        const checkpoints = [];
        if (isPlainObject(raw.checkpoints)) {
          for (const [key, value] of Object.entries(raw.checkpoints)) {
            if (key && isPlainObject(value) && typeof value.owner === 'string' && Array.isArray(value.pending)) {
              checkpoints.push([key, value]);
            }
          }
        }
        const handledSelfIds = Array.isArray(raw.handledSelfIds)
          ? raw.handledSelfIds.slice(-2000).filter((id) => typeof id === 'string' && id)
          : [];
        bridgeState = { cursorsByStore, cursorsByUrl, checkpoints, handledSelfIds };
      }
    }
  }

  // --- ${WA_BRIDGE_CURSOR_PATH}.inbound.json ---
  {
    const filePath = inboundPath;
    const res = readJsonFileLegacy(filePath);
    if (res.transientError) noteTransient('inboundDecisions', 'inbound-decisions', filePath, res.transientError);
    else if (res.exists) {
      if (res.corrupt) markCorrupt('inboundDecisions', filePath, 'json_corrupt');
      else {
        const state = res.value;
        const valid = isPlainObject(state) && state.version === 1 &&
          Array.isArray(state.completed) && state.completed.every(validKey) &&
          Array.isArray(state.pending) && state.pending.length <= HISTORY_LIMIT &&
          state.pending.every(validAttempt) &&
          Array.isArray(state.offered) &&
          state.offered.every((pair) =>
            Array.isArray(pair) && validKey(pair[0]) && typeof pair[1] === 'string' && pair[1]) &&
          (state.revisions === undefined || (
            Array.isArray(state.revisions) &&
            state.revisions.every((pair) => Array.isArray(pair) && validKey(pair[0]) && validKey(pair[1]))
          ));
        if (!valid) {
          markCorrupt('inboundDecisions', filePath, 'schema_invalid');
        } else {
          inboundState = {
            completed: state.completed.slice(-HISTORY_LIMIT),
            pending: state.pending,
            offered: state.offered.slice(-HISTORY_LIMIT),
            revisions: (state.revisions || []).slice(-HISTORY_LIMIT),
          };
        }
      }
    }
  }

  // --- blocks.jsonl ---
  {
    const filePath = paths.blockLog;
    const read = readLegacyText(filePath);
    if (read.transientError) noteTransient('blocks', 'blocks', filePath, read.transientError);
    else if (read.exists) {
      for (const line of String(read.text).split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line.trim());
          if (isPlainObject(parsed)) blockRecords.push(parsed);
        } catch { /* malformed legacy JSONL lines are ignored */ }
      }
    }
  }

  stateDb.transaction(() => {
    insertOperatorMode(stateDb, operatorRows);
    insertReviewItems(stateDb, queueItems);
    insertCooldowns(stateDb, cooldownRows);
    insertNames(stateDb, namesRows);
    insertRestored(stateDb, restoredRows);
    if (recentContext) insertRecentContext(stateDb, recentContext.raw, recentContext.accountId);
    if (bridgeState) insertBridgeState(stateDb, bridgeState);
    if (inboundState) insertInboundState(stateDb, inboundState);
    if (blockRecords.length) insertBlockLog(stateDb, blockRecords);
    for (const [key, reason] of corruptMarkers) writeMeta(stateDb, key, reason);
    if (summary.transientErrors.length === 0) {
      writeMeta(stateDb, LEGACY_IMPORTED_KEY, new Date().toISOString());
    }
  });

  if (summary.transientErrors.length === 0) {
    stateDb.clearLegacyTransient?.();
    summary.imported = true;
  } else {
    summary.imported = false;
  }
  /** @type {Array<[string, number]>} */
  const migratedCounts = [
    ['operator-mode', operatorRows.length],
    ['review-queue', queueItems.length],
    ['llm-review-cooldown', cooldownRows.reduce((n, [, entries]) => n + entries.length, 0)],
    ['bot-contact-names', namesRows.reduce((n, [, entries]) => n + entries.length, 0)],
    ['user-restored-chats', restoredRows.reduce((n, [, ids]) => n + ids.length, 0)],
    ['recent-context', recentContext ? 1 : 0],
    ['wa-bridge-cursor', bridgeState ? 1 : 0],
    ['inbound-decisions', inboundState ? 1 : 0],
    ['blocks', blockRecords.length],
  ];
  for (const [name, count] of migratedCounts) {
    if (count > 0) summary.migrated.push(String(name));
  }
  return summary;
}

module.exports = {
  LEGACY_IMPORTED_KEY,
  CORRUPT_KEYS,
  migrateLegacyStateFiles,
};
