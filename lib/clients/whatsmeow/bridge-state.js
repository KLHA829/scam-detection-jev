'use strict';

const crypto = require('crypto');
const { createDbStateStore, defaultBotStateDbPath } = require('../../store/db');
const log = require('../../core/log');

const MAX_HANDLED_SELF_IDS = 2000;
const MAX_OWNER_KEY_CACHE = 16;
/** @type {Map<string, string>} */
const ownerKeyCache = new Map();

const LEGACY_CURSOR_CORRUPT_KEY = 'legacy_corrupt:wa-bridge-cursor';

// Keep raw owner numbers and message content out of the transport checkpoint.
function ownerKey(wid) {
  const cached = ownerKeyCache.get(wid);
  if (cached !== undefined) return cached;
  const key = crypto.createHash('sha256').update(wid).digest('hex');
  if (ownerKeyCache.size >= MAX_OWNER_KEY_CACHE) {
    ownerKeyCache.delete(ownerKeyCache.keys().next().value);
  }
  ownerKeyCache.set(wid, key);
  return key;
}

function defaultCursorPath(env = process.env) {
  return defaultBotStateDbPath(env);
}

function parseBridgeCursorEntries(entries) {
  /** @type {Array<[string, string]>} */
  const out = [];
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return out;
  for (const [k, v] of Object.entries(entries)) {
    if (k && typeof v === 'string' && v) out.push([k, v]);
  }
  return out;
}

function emptyBridgeState() {
  return {
    cursorsByStore: /** @type {Array<[string, string]>} */ ([]),
    cursorsByUrl: /** @type {Array<[string, string]>} */ ([]),
    checkpoints: /** @type {Array<[string, any]>} */ ([]),
    handledSelfIds: /** @type {string[]} */ ([]),
  };
}

function parseBridgeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBridgeState();
  const handledSelfIds = Array.isArray(raw.handledSelfIds)
    ? raw.handledSelfIds
        .slice(-MAX_HANDLED_SELF_IDS)
        .filter((id) => typeof id === 'string' && id)
    : [];
  return {
    cursorsByStore: parseBridgeCursorEntries(raw.cursorsByStore),
    cursorsByUrl: parseBridgeCursorEntries(raw.cursorsByUrl),
    checkpoints: Object.entries(raw.checkpoints || {}).filter(([, value]) =>
      value && typeof value.owner === 'string' && Array.isArray(value.pending)),
    handledSelfIds,
  };
}

function readBridgeRaw(db) {
  /** @type {Record<string, string>} */
  const cursorsByStore = {};
  /** @type {Record<string, string>} */
  const cursorsByUrl = {};
  const cursorRows = db.prepare(
    'SELECT store_key, cursor_id, is_legacy_url FROM bridge_cursors ORDER BY rowid ASC',
  ).all();
  for (const row of cursorRows) {
    if (Number(row.is_legacy_url) === 1) cursorsByUrl[String(row.store_key)] = String(row.cursor_id);
    else cursorsByStore[String(row.store_key)] = String(row.cursor_id);
  }
  /** @type {Record<string, any>} */
  const checkpoints = {};
  const checkpointRows = db.prepare(
    'SELECT store_key, owner, data_json FROM bridge_checkpoints ORDER BY rowid ASC',
  ).all();
  for (const row of checkpointRows) {
    try {
      const parsed = JSON.parse(String(row.data_json));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.owner !== 'string') parsed.owner = String(row.owner);
        if (Array.isArray(parsed.pending)) checkpoints[String(row.store_key)] = parsed;
      }
    } catch { /* skip malformed row */ }
  }
  const handledSelfIds = db.prepare(
    'SELECT message_id FROM bridge_handled_self_ids ORDER BY seq ASC',
  ).all().map((row) => String(row.message_id));
  return { cursorsByStore, cursorsByUrl, checkpoints, handledSelfIds };
}

function writeBridgeRaw(db, raw) {
  db.prepare('DELETE FROM bridge_cursors').run();
  db.prepare('DELETE FROM bridge_checkpoints').run();
  db.prepare('DELETE FROM bridge_handled_self_ids').run();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const cursorStmt = db.prepare(
    'INSERT OR IGNORE INTO bridge_cursors (store_key, cursor_id, is_legacy_url) VALUES (?, ?, ?)',
  );
  for (const [key, id] of Object.entries(raw.cursorsByStore || {})) {
    if (key && typeof id === 'string' && id) cursorStmt.run(key, id, 0);
  }
  for (const [key, id] of Object.entries(raw.cursorsByUrl || {})) {
    if (key && typeof id === 'string' && id) cursorStmt.run(key, id, 1);
  }
  const checkpointStmt = db.prepare(
    'INSERT INTO bridge_checkpoints (store_key, owner, data_json) VALUES (?, ?, ?)',
  );
  for (const [key, value] of Object.entries(raw.checkpoints || {})) {
    if (!key || !value || typeof value !== 'object' || typeof value.owner !== 'string' ||
        !Array.isArray(value.pending)) continue;
    checkpointStmt.run(key, value.owner, JSON.stringify(value));
  }
  const handledStmt = db.prepare(
    'INSERT OR IGNORE INTO bridge_handled_self_ids (message_id) VALUES (?)',
  );
  const ids = Array.isArray(raw.handledSelfIds) ? raw.handledSelfIds.slice(-MAX_HANDLED_SELF_IDS) : [];
  for (const id of ids) {
    if (typeof id === 'string' && id) handledStmt.run(id);
  }
}

/** @param {{ stateDb?: any, dbPath?: string | null, env?: NodeJS.ProcessEnv, onCorrupt?: (reason: string) => any }} [options] */
function createBridgeStateStore({ stateDb = null, dbPath = null, env = process.env, onCorrupt } = {}) {
  const cursorsByStore = new Map();
  const checkpoints = new Map();
  const legacyCursorsByUrl = new Map();
  const handledSelfIds = new Set();
  const migratedLegacyUrls = new Set();

  function applyState(state) {
    for (const [k, v] of state.cursorsByStore) cursorsByStore.set(k, v);
    for (const [k, v] of state.checkpoints) checkpoints.set(k, v);
    for (const [k, v] of state.cursorsByUrl) legacyCursorsByUrl.set(k, v);
    for (const id of state.handledSelfIds) handledSelfIds.add(id);
  }

  function mergeRecovered(diskState) {
    for (const [k, v] of diskState.checkpoints) {
      const current = checkpoints.get(k);
      if (!current) checkpoints.set(k, v);
      else if (current.owner === v.owner) {
        current.pending = [...new Set([...v.pending, ...current.pending])];
        current.gap ??= v.gap;
        current.at ??= v.at;
      }
    }
    const inMemoryStoreCursors = [...cursorsByStore.entries()];
    cursorsByStore.clear();
    for (const [k, v] of diskState.cursorsByStore) cursorsByStore.set(k, v);
    for (const [k, v] of inMemoryStoreCursors) cursorsByStore.set(k, v);

    const inMemoryLegacyCursors = [...legacyCursorsByUrl.entries()];
    legacyCursorsByUrl.clear();
    for (const [k, v] of diskState.cursorsByUrl) {
      if (!migratedLegacyUrls.has(k)) legacyCursorsByUrl.set(k, v);
    }
    for (const [k, v] of inMemoryLegacyCursors) legacyCursorsByUrl.set(k, v);
    migratedLegacyUrls.clear();

    const mergedIds = new Set(diskState.handledSelfIds);
    for (const id of handledSelfIds) {
      mergedIds.delete(id);
      mergedIds.add(id);
    }
    while (mergedIds.size > MAX_HANDLED_SELF_IDS) {
      const oldest = mergedIds.values().next().value;
      if (oldest === undefined) break;
      mergedIds.delete(oldest);
    }
    handledSelfIds.clear();
    for (const id of mergedIds) handledSelfIds.add(id);
  }

  const store = createDbStateStore({
    stateDb,
    dbPath,
    env,
    label: 'wa-bridge cursor',
    onCorrupt,
    durable: false,
    legacyCorruptKey: LEGACY_CURSOR_CORRUPT_KEY,
    readRaw: readBridgeRaw,
    parse: parseBridgeState,
    empty: emptyBridgeState,
    writeRaw: writeBridgeRaw,
    mergeRecovered,
  });

  function persist() {
    if (!store.path) return true;
    if (store.isCorrupt()) return false;
    try {
      store.write(() => ({
        cursorsByStore: Object.fromEntries(cursorsByStore),
        cursorsByUrl: Object.fromEntries(legacyCursorsByUrl),
        checkpoints: Object.fromEntries(checkpoints),
        handledSelfIds: Array.from(handledSelfIds).slice(-MAX_HANDLED_SELF_IDS),
      }));
      return true;
    } catch (err) {
      log.warn('wa-bridge cursor save failed', {
        error: err && err.message ? err.message : String(err),
      });
      return false;
    }
  }

  applyState(store.load().state);

  return {
    persist,
    bind(cursorKey, wid) {
      store.recover();
      const owner = ownerKey(wid);
      const previous = checkpoints.get(cursorKey);
      if (previous?.owner === owner) return previous;
      if (previous) cursorsByStore.delete(cursorKey);
      const checkpoint = { owner, pending: [], at: null, gap: null };
      checkpoints.set(cursorKey, checkpoint);
      return checkpoint;
    },
    priorLink(cursorKey, wid) {
      const owner = ownerKey(wid);
      for (const [key, entry] of checkpoints) {
        if (entry.owner === owner && key !== cursorKey) return { wid, key, checkpoint: entry };
      }
      return undefined;
    },
    /** Cursors are keyed by the bridge's durable store id; URL keys predate it. */
    getCursor(cursorKey, legacyUrl, wid) {
      if (!cursorKey) return '';
      store.recover();
      const checkpoint = checkpoints.get(cursorKey);
      if (checkpoint && wid && checkpoint.owner !== ownerKey(wid)) return '';
      return cursorsByStore.get(cursorKey) || (legacyUrl && legacyCursorsByUrl.get(legacyUrl)) || '';
    },
    setCursor(cursorKey, id, legacyUrl) {
      if (!cursorKey || !id) return true;
      store.recover();
      const migrated = Boolean(legacyUrl) && legacyCursorsByUrl.delete(legacyUrl);
      if (legacyUrl && store.isDegraded()) migratedLegacyUrls.add(legacyUrl);
      if (cursorsByStore.get(cursorKey) === id && !migrated) return true;
      cursorsByStore.set(cursorKey, id);
      return persist();
    },
    isDegraded() {
      store.recover();
      return store.isDegraded();
    },
    hasHandledSelfId(id) {
      if (!id) return false;
      store.recover();
      return handledSelfIds.has(id);
    },
    markHandledSelfId(id) {
      if (!id) return;
      store.recover();
      if (handledSelfIds.has(id)) return;
      handledSelfIds.add(id);
      while (handledSelfIds.size > MAX_HANDLED_SELF_IDS) {
        const oldest = handledSelfIds.values().next().value;
        handledSelfIds.delete(oldest);
      }
      persist();
    },
  };
}

function eventTime(at) {
  return Number.isSafeInteger(at) && at > 0 && at <= Date.now() ? at : null;
}

function epochOfEventId(id) {
  if (typeof id !== 'string') return '';
  const idx = id.indexOf(':');
  return idx > 0 ? id.slice(0, idx) : '';
}

function alreadyCommitted(id, cursor) {
  if (!id || !cursor) return false;
  if (id === cursor) return true;
  const epoch = epochOfEventId(id);
  return epoch && epoch === epochOfEventId(cursor) &&
    Number(id.slice(epoch.length + 1)) <= Number(cursor.slice(epoch.length + 1));
}

module.exports = {
  MAX_HANDLED_SELF_IDS,
  LEGACY_CURSOR_CORRUPT_KEY,
  ownerKey,
  defaultCursorPath,
  parseBridgeCursorEntries,
  emptyBridgeState,
  parseBridgeState,
  readBridgeRaw,
  writeBridgeRaw,
  createBridgeStateStore,
  eventTime,
  epochOfEventId,
  alreadyCommitted,
};
